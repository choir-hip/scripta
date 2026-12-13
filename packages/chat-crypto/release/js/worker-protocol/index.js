// The port over a message channel. The crypto runs on one side (a dedicated
// worker holding the WebAssembly binding, or a native plugin); the chat
// client holds the other. Both sides exchange plain messages that survive
// both structured cloning and JSON (README, "The JSON rule"), so the same
// shapes serve a `MessagePort`, a `Worker`, or a native bridge that carries
// JSON.
//
// Messages (every one carries `v`, the protocol version):
//
//   client -> crypto
//     { v, t: "call", id, method, args }          a port method and its arguments
//     { v, t: "transport-result", id, response }  the answer to a "transport" message
//
//   crypto -> client
//     { v, t: "ready", protocol }                 sent once when the side is listening
//     { v, t: "result", id, result }              a method's `Result`, by the call's id
//     { v, t: "transport", id, request }          an `OutgoingRequest` for the client to send
//     { v, t: "transport-abort", id }             give up on that request (abort it, then answer)
//
// Each side checks every message's shape and drops (or answers with a typed
// error) anything else. The version is checked at "ready": a client and a
// crypto side of different versions answer every call `protocol-mismatch`.
//
// The crypto side never talks to the network itself: every request goes to
// the client as a "transport" message and comes back as a
// "transport-result", so the client keeps its own HTTP stack, auth and
// rate limits. A request with no answer within `transportTimeoutMs` gets a
// "transport-abort"; the crypto side still waits for its answer (the
// client's transport must settle), so the one-key-upload gate holds at the
// network too.
//
// The client sends no call before the crypto side's "ready": a dedicated
// worker drops a message that arrives before its module has loaded and
// added its listener.
//
// A call's timeout (`callTimeoutMs`) counts only the crypto side's own
// time: it is paused while any of the side's transport requests is with
// the client, and starts again when the last is answered. A call that
// still has no answer counts as a stopped module.
//
// A WebAssembly module that stopped cannot be loaded again in its realm, so
// `CryptoWorkerClient.recreate()` after `module-stopped` with
// `restartRealm: true` terminates the worker, starts a new one and opens
// the same store with the parameters of the last successful `open`.
//
// In a browser worker (a `WorkerGlobalScope`), a stored store is served only
// through `withStoreLocks` (README, "The owner lock"): `open` of a store with
// a `storeName`, and `destroy` of one, answer `store-unavailable` unless the
// served port came from it, or the host opts out by name
// (`storesWithoutLocks: true`: tests, and hosts where one realm owns the
// store). A memory store (no `storeName`) has nothing to share and is served
// either way.
import { err, PORT_METHODS } from "../port.js";
import { hasStoreLocks } from "./store-locks.js";
export const PROTOCOL_VERSION = 7;
const realClock = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h),
};
const METHODS = new Set(PORT_METHODS);
const isObject = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const isId = (x) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const isString = (x) => typeof x === "string";
/** Posts, and reports whether the message could be sent (a value that cannot be cloned throws in `postMessage`). */
function tryPost(endpoint, message) {
    try {
        endpoint.postMessage(message);
        return true;
    }
    catch {
        return false;
    }
}
const NO_STORE_LOCKS = {
    code: "store-unavailable",
    message: "this worker serves a stored store only through withStoreLocks (or with storesWithoutLocks: true where nothing else can open it)",
};
/** A browser worker's realm (dedicated, shared or service). */
function inBrowserWorker() {
    return typeof globalThis.WorkerGlobalScope !== "undefined";
}
/** A call that opens or deletes a stored store (one with a name). */
function touchesStoredStore(method, args) {
    if (method === "open") {
        const name = isObject(args[0]) ? args[0].storeName : undefined;
        return typeof name === "string" && name !== "";
    }
    return method === "destroy" && typeof args[0] === "string" && args[0] !== "";
}
/**
 * Serves a port on an endpoint. `makePort` receives the transport that
 * forwards requests to the client, and returns the port (for example
 * `new WasmCrypto({ binding, transport })`).
 */
export function serveCryptoPort(endpoint, makePort, options = {}) {
    const clock = options.clock ?? realClock;
    const pending = new Map();
    let nextId = 0;
    let closed = false;
    const transportTimeout = options.transportTimeoutMs ?? 120_000;
    const post = (m) => tryPost(endpoint, m);
    const transport = {
        send(request) {
            if (closed)
                return Promise.resolve({ ok: false, retryable: true, message: "the crypto side closed" });
            const id = nextId++;
            return new Promise((resolve) => {
                // Past the deadline the client is asked to abort, and the answer (an abort's failure, or a late success) still awaited.
                const timer = clock.setTimeout(() => post({ v: PROTOCOL_VERSION, t: "transport-abort", id }), transportTimeout);
                pending.set(id, (r) => {
                    clock.clearTimeout(timer);
                    resolve(r);
                });
                if (!post({ v: PROTOCOL_VERSION, t: "transport", id, request })) {
                    pending.delete(id);
                    clock.clearTimeout(timer);
                    resolve({ ok: false, retryable: false, message: "the request could not be sent over the channel" });
                }
            });
        },
    };
    const port = makePort(transport);
    const needsLocks = options.storesWithoutLocks !== true && inBrowserWorker() && !hasStoreLocks(port);
    const reply = (id, result) => {
        if (post({ v: PROTOCOL_VERSION, t: "result", id, result }))
            return;
        post({ v: PROTOCOL_VERSION, t: "result", id, result: err({ code: "internal", message: "the result could not be sent over the channel" }) });
    };
    const listener = (event) => {
        const m = event.data;
        if (!isObject(m) || !isId(m.id))
            return;
        if (m.v !== PROTOCOL_VERSION) {
            if (m.t === "call")
                reply(m.id, err(mismatch(m.v)));
            return;
        }
        if (m.t === "transport-result") {
            const answer = pending.get(m.id);
            if (!answer)
                return;
            pending.delete(m.id);
            answer(isTransportResponse(m.response) ? m.response : { ok: false, retryable: false, message: "the client sent a malformed transport answer" });
            return;
        }
        if (m.t !== "call")
            return;
        const id = m.id;
        if (!isString(m.method) || !METHODS.has(m.method)) {
            reply(id, err({ code: "invalid-argument", message: "unknown method", argument: "method" }));
            return;
        }
        if (!Array.isArray(m.args) || m.args.length > 4) {
            reply(id, err({ code: "invalid-argument", message: "the arguments must be an array", argument: "args" }));
            return;
        }
        const method = m.method;
        if (needsLocks && touchesStoredStore(method, m.args)) {
            reply(id, err(NO_STORE_LOCKS));
            return;
        }
        const fn = port[method];
        Promise.resolve()
            .then(() => fn.apply(port, m.args))
            .then((result) => reply(id, isResult(result) ? result : err({ code: "internal", message: "the port gave a malformed result" })), () => reply(id, err({ code: "internal", message: `an unexpected failure in ${method}` })));
    };
    endpoint.addEventListener("message", listener);
    endpoint.start?.();
    post({ v: PROTOCOL_VERSION, t: "ready", protocol: PROTOCOL_VERSION });
    return {
        close() {
            closed = true;
            endpoint.removeEventListener("message", listener);
            for (const answer of pending.values())
                answer({ ok: false, retryable: true, message: "the crypto side closed" });
            pending.clear();
        },
    };
}
function mismatch(received) {
    return {
        code: "protocol-mismatch",
        message: "the client and the crypto side speak different protocol versions: load matching builds",
        expected: PROTOCOL_VERSION,
        received: typeof received === "number" ? received : null,
    };
}
function isTransportResponse(x) {
    if (!isObject(x))
        return false;
    if (x.ok === true)
        return isString(x.body);
    return x.ok === false && typeof x.retryable === "boolean" && isString(x.message);
}
const REQUEST_KINDS = new Set(["keys-upload", "keys-query", "keys-claim", "to-device", "signature-upload", "signing-keys-upload", "room-message"]);
/** An `OutgoingRequest`'s shape, checked on the client before its transport sees it. */
export function isOutgoingRequest(x) {
    if (!isObject(x) || !isString(x.kind) || !REQUEST_KINDS.has(x.kind) || !isString(x.body))
        return false;
    switch (x.kind) {
        case "to-device":
            return isString(x.id) && isString(x.eventType) && isString(x.txnId);
        case "room-message":
            return isString(x.id) && isString(x.roomId) && isString(x.eventType) && isString(x.txnId);
        case "signature-upload":
            return x.id === null || isString(x.id);
        case "signing-keys-upload":
            return x.id === null;
        default:
            return isString(x.id);
    }
}
/** `CryptoPort` on the client's side of the channel. */
export class CryptoWorkerClient {
    options;
    clock;
    side;
    /** Resolves when the current side sent "ready": a worker drops messages that arrive before its module has loaded and listens. */
    ready = Promise.resolve();
    markReady = () => undefined;
    listener;
    calls = new Map();
    /** The side's transport requests the client is still sending, with their abort controllers. */
    transports = new Map();
    nextId = 0;
    lastOpen = null;
    lastRefusedUsers = null;
    refusedEpoch = 0;
    refuseTurn = Promise.resolve();
    recreateCount = 0;
    recreateIdle = Promise.resolve();
    resolveRecreateIdle = null;
    recoveryGate = Promise.resolve();
    /** Set when this side decided the crypto side is gone (a timeout); cleared by `recreate()`. */
    stopped = null;
    /** The version a crypto side announced, when it is not ours. */
    mismatched = null;
    /** How many crypto sides were started (for tests and diagnostics). */
    spawned = 0;
    constructor(options) {
        this.options = options;
        this.clock = options.clock ?? realClock;
        this.listener = () => undefined;
        this.side = this.start();
    }
    start() {
        this.ready = new Promise((resolve) => (this.markReady = resolve));
        this.mismatched = null;
        const side = this.options.spawn();
        this.spawned += 1;
        const listener = (event) => this.onMessage(side, event.data);
        side.endpoint.addEventListener("message", listener);
        side.endpoint.start?.();
        this.listener = listener;
        return side;
    }
    onMessage(side, m) {
        if (side !== this.side || !isObject(m))
            return;
        if (m.t === "ready") {
            if (m.v !== PROTOCOL_VERSION || m.protocol !== PROTOCOL_VERSION) {
                const received = typeof m.protocol === "number" ? m.protocol : typeof m.v === "number" ? m.v : null;
                this.mismatched = { received };
            }
            this.markReady();
            return;
        }
        if (m.v !== PROTOCOL_VERSION || !isId(m.id))
            return;
        if (m.t === "result") {
            const call = this.calls.get(m.id);
            if (!call)
                return;
            this.calls.delete(m.id);
            this.clock.clearTimeout(call.timer);
            call.answer(isResult(m.result) ? m.result : err({ code: "internal", message: "the crypto side sent a malformed result" }));
            return;
        }
        if (m.t === "transport-abort") {
            this.transports.get(m.id)?.abort();
            return;
        }
        if (m.t === "transport") {
            const id = m.id;
            if (this.transports.has(id))
                return;
            const request = m.request;
            if (!isOutgoingRequest(request)) {
                tryPost(side.endpoint, { v: PROTOCOL_VERSION, t: "transport-result", id, response: { ok: false, retryable: false, message: "malformed request" } });
                return;
            }
            const controller = new AbortController();
            this.transports.set(id, controller);
            this.pauseTimers();
            Promise.resolve()
                .then(() => this.options.transport.send(request, { signal: controller.signal }))
                .then((r) => (isTransportResponse(r) ? r : { ok: false, retryable: false, message: "the transport gave a malformed answer" }))
                .catch((e) => ({ ok: false, retryable: true, message: e instanceof Error ? e.message : String(e) }))
                .then((response) => {
                this.transports.delete(id);
                if (side !== this.side)
                    return;
                tryPost(side.endpoint, { v: PROTOCOL_VERSION, t: "transport-result", id, response });
                if (this.transports.size === 0)
                    this.armTimers();
            });
        }
    }
    stoppedError(reason) {
        return { code: "module-stopped", message: `the crypto worker stopped (${reason}): recreate it`, restartRealm: true };
    }
    get timeoutMs() {
        // Above the crypto side's own longest guard (a sync's, 300 s), so the core's guard decides first.
        return this.options.callTimeoutMs ?? 360_000;
    }
    arm(id, call) {
        this.clock.clearTimeout(call.timer);
        call.timer = this.clock.setTimeout(() => {
            if (!this.calls.has(id))
                return;
            this.calls.delete(id);
            this.markStopped(`no answer to ${call.method} within ${this.timeoutMs} ms of the crypto side's own time`);
            call.answer(err(this.stoppedError(this.stopped ?? "timeout")));
        }, this.timeoutMs);
    }
    /** A transport request is with the client: network time is not the crypto side's. */
    pauseTimers() {
        for (const call of this.calls.values()) {
            this.clock.clearTimeout(call.timer);
            call.timer = null;
        }
    }
    /** No transport request outstanding: every call's clock starts again, in full. */
    armTimers() {
        for (const [id, call] of this.calls)
            this.arm(id, call);
    }
    call(method, args) {
        return (async () => {
            while (this.recreateCount > 0)
                await this.recreateIdle;
            return this.send(method, args);
        })();
    }
    sendTyped(method, args) {
        return this.send(method, args);
    }
    send(method, args) {
        if (this.stopped)
            return Promise.resolve(err(this.stoppedError(this.stopped)));
        const id = this.nextId++;
        const side = this.side;
        return new Promise((resolve) => {
            const call = { method, answer: resolve, timer: null };
            this.calls.set(id, call);
            if (this.transports.size === 0)
                this.arm(id, call);
            // Sent once the side is listening (the timeout above covers the wait).
            void this.ready.then(() => {
                if (side !== this.side || !this.calls.has(id))
                    return;
                if (this.mismatched) {
                    this.calls.delete(id);
                    this.clock.clearTimeout(call.timer);
                    resolve(err({ ...mismatch(this.mismatched.received) }));
                    return;
                }
                if (!tryPost(side.endpoint, { v: PROTOCOL_VERSION, t: "call", id, method, args })) {
                    this.calls.delete(id);
                    this.clock.clearTimeout(call.timer);
                    resolve(err({ code: "invalid-argument", message: "the arguments cannot be sent to the crypto side (not plain data)", argument: "args" }));
                }
            });
        });
    }
    markStopped(reason) {
        if (this.stopped)
            return;
        this.stopped = reason;
        const waiting = [...this.calls.values()];
        this.calls.clear();
        for (const call of waiting) {
            this.clock.clearTimeout(call.timer);
            call.answer(err(this.stoppedError(reason)));
        }
        for (const controller of this.transports.values())
            controller.abort();
        this.transports.clear();
        this.side.endpoint.removeEventListener("message", this.listener);
        this.side.terminate();
    }
    /** A new crypto side in place of a stopped one (nothing opened). */
    restart() {
        this.side.endpoint.removeEventListener("message", this.listener);
        this.side.terminate();
        this.stopped = null;
        this.side = this.start();
    }
    /** Settles once the last lifecycle call made has posted its message to the crypto side. */
    posted = Promise.resolve();
    /**
     * `open`, `close`, `destroy` and `recreate` reach the crypto side in
     * the order they were made, so the driver's lifecycle order there is
     * the caller's: each waits until the one before it has posted its call
     * (a destroy after its own health check), not for its answer. The
     * crypto side runs calls as they arrive.
     */
    async ordered(fn) {
        const before = this.posted;
        let sent = () => undefined;
        this.posted = new Promise((resolve) => (sent = resolve));
        await before;
        await this.recoveryGate;
        try {
            return await fn(sent);
        }
        finally {
            sent();
        }
    }
    open(params) {
        return this.ordered((sent) => {
            const epochBefore = this.refusedEpoch;
            if (this.lastOpen === null)
                this.lastRefusedUsers = null;
            return this.openNow(params, sent, epochBefore);
        });
    }
    async openNow(params, sent = () => undefined, resetRefusedEpoch = null) {
        const answer = this.sendTyped("open", [params]);
        sent();
        const r = await answer;
        if (r.ok) {
            this.lastOpen = params;
            if (resetRefusedEpoch !== null && this.refusedEpoch === resetRefusedEpoch) {
                this.lastRefusedUsers = null;
            }
        }
        return r;
    }
    close() {
        return this.ordered(async (sent) => {
            const answer = this.sendTyped("close", []);
            sent();
            const r = await answer;
            if (r.ok) {
                this.lastOpen = null;
                this.lastRefusedUsers = null;
            }
            return r;
        });
    }
    /**
     * Deletes the store. A worker whose module stopped still holds the
     * store's databases open, so it is replaced by a fresh one first.
     */
    destroy(storeName) {
        return this.ordered(async (sent) => {
            if (!this.stopped) {
                const h = await this.sendTyped("health", []);
                if (!h.ok || h.value.moduleStopped)
                    this.markStopped("the module stopped");
            }
            if (this.stopped)
                this.restart();
            const answer = this.sendTyped("destroy", [storeName]);
            sent();
            const r = await answer;
            if (r.ok && (!this.lastOpen || storeName === this.lastOpen.storeName)) {
                this.lastOpen = null;
                this.lastRefusedUsers = null;
            }
            return r;
        });
    }
    health = () => this.call("health", []);
    /**
     * After the module stopped in a realm that cannot reload it (or the
     * worker stopped answering): a new worker, opened on the same store.
     * Otherwise the crypto side's own `recreate()`.
     */
    recreate() {
        if (this.recreateCount === 0) {
            this.recreateIdle = new Promise((resolve) => {
                this.resolveRecreateIdle = resolve;
            });
        }
        this.recreateCount += 1;
        return this.ordered(async (sent) => {
            if (!this.stopped) {
                const answer = this.sendTyped("recreate", []);
                sent();
                const r = await answer;
                if (r.ok || r.error.code !== "module-stopped" || !r.error.restartRealm)
                    return r;
                this.markStopped(r.error.message);
            }
            let releaseRecovery = () => undefined;
            const prevGate = this.recoveryGate;
            this.recoveryGate = new Promise((resolve) => (releaseRecovery = resolve));
            await prevGate;
            try {
                // A new worker (the module stopped): it starts with no store open, so its open is this call's own.
                const params = this.lastOpen;
                if (!params)
                    return err({ code: "not-open", message: "nothing was open to recreate" });
                const refusedUsers = this.lastRefusedUsers ? [...this.lastRefusedUsers] : null;
                this.restart();
                const opened = await this.openNow(params);
                if (!opened.ok || refusedUsers === null)
                    return opened;
                let applied;
                try {
                    applied = await this.sendTyped("setRefusedUsers", [refusedUsers]);
                }
                catch (e) {
                    const reason = e instanceof Error ? e.message : "failed to replay refused users";
                    this.markStopped(reason);
                    return err(this.stoppedError(this.stopped ?? reason));
                }
                if (!applied.ok) {
                    this.markStopped(`failed to replay refused users (${applied.error.code})`);
                    return applied;
                }
                return opened;
            }
            finally {
                releaseRecovery();
            }
        }).finally(() => {
            this.recreateCount -= 1;
            if (this.recreateCount === 0) {
                const resolve = this.resolveRecreateIdle;
                this.resolveRecreateIdle = null;
                resolve?.();
            }
        });
    }
    /** Stops the crypto side for good (`close()` first to release the store cleanly). */
    terminate() {
        this.markStopped("terminated");
    }
    receiveSync = (...a) => this.call("receiveSync", a);
    flushRequests = () => this.call("flushRequests", []);
    setRoomEncryption = (...a) => this.call("setRoomEncryption", a);
    roomSupport = (...a) => this.call("roomSupport", a);
    prepareRoom = (...a) => this.call("prepareRoom", a);
    encryptRoomEvent = (...a) => this.call("encryptRoomEvent", a);
    discardRoomKey = (...a) => this.call("discardRoomKey", a);
    async setRefusedUsers(userIds) {
        const copy = Array.isArray(userIds) ? [...userIds] : userIds;
        const run = this.refuseTurn.then(async () => {
            const r = await this.call("setRefusedUsers", [copy]);
            if (r.ok) {
                this.refusedEpoch += 1;
                this.lastRefusedUsers = copy;
            }
            return r;
        });
        this.refuseTurn = run.then(() => undefined, () => undefined);
        return run;
    }
    decryptRoomEvent = (...a) => this.call("decryptRoomEvent", a);
    userDevices = (...a) => this.call("userDevices", a);
    identityState = (...a) => this.call("identityState", a);
    acknowledgeIdentityChange = (...a) => this.call("acknowledgeIdentityChange", a);
    withdrawVerification = (...a) => this.call("withdrawVerification", a);
    crossSigningStatus = () => this.call("crossSigningStatus", []);
    bootstrapCrossSigning = () => this.call("bootstrapCrossSigning", []);
    startVerification = (...a) => this.call("startVerification", a);
    acceptVerification = (...a) => this.call("acceptVerification", a);
    startSas = (...a) => this.call("startSas", a);
    acceptSas = (...a) => this.call("acceptSas", a);
    confirmSas = (...a) => this.call("confirmSas", a);
    rejectSas = (...a) => this.call("rejectSas", a);
    cancelVerification = (...a) => this.call("cancelVerification", a);
    showQrCode = (...a) => this.call("showQrCode", a);
    scanQrCode = (...a) => this.call("scanQrCode", a);
    confirmQrScanned = (...a) => this.call("confirmQrScanned", a);
    verification = (...a) => this.call("verification", a);
    verifications = () => this.call("verifications", []);
    prekeyHealth = () => this.call("prekeyHealth", []);
    retireAfterRestore = (...a) => this.call("retireAfterRestore", a);
    takeEvents = () => this.call("takeEvents", []);
}
const CRYPTO_ERROR_CODES = new Set(Object.keys({
    "module-stopped": true,
    "not-open": true,
    "already-open": true,
    "store-in-use": true,
    "invalid-argument": true,
    "sync-in-flight": true,
    "sync-out-of-order": true,
    "sync-failed": true,
    "sync-unprocessable": true,
    "transport-failed": true,
    "room-not-encrypted": true,
    "room-unsupported": true,
    "identity-needs-acknowledgement": true,
    "own-identity-not-ready": true,
    "room-key-not-shared": true,
    "claims-did-not-settle": true,
    "retirement-not-needed": true,
    "keys-waiting-for-upload": true,
    "unknown-verification": true,
    "verification-step-refused": true,
    "identity-exists": true,
    "unknown-identity": true,
    "recipient-refused": true,
    "storage-failed": true,
    "store-deleted": true,
    "store-unavailable": true,
    "store-incomplete": true,
    "wrong-passphrase": true,
    "read-only": true,
    "protocol-mismatch": true,
    internal: true,
}));
/** A `Result`'s shape: a success carries a value that is not `undefined` (JSON has none), a failure a typed error. */
export function isResult(x) {
    if (!isObject(x))
        return false;
    if (x.ok === true)
        return "value" in x && x.value !== undefined;
    return x.ok === false && isObject(x.error) && isString(x.error.code) && CRYPTO_ERROR_CODES.has(x.error.code) && isString(x.error.message);
}
export { withStoreLocks, storeWriterLockName, storeAliveLockName } from "./store-locks.js";
