// The crypto interface the chat client codes against. Everything that
// crosses it is plain data (strings, numbers, booleans, plain objects and
// arrays), so the same interface can be carried over a message channel: to a
// dedicated worker that runs the WebAssembly binding (worker-protocol/), or
// to a native plugin on mobile. Every method is async and resolves to a
// `Result`: a typed value or a typed error, never a thrown string.
//
// The JSON rule, so that a bridge which carries JSON (a native plugin)
// carries the port unchanged: no value is ever `undefined`. A method with
// nothing to return answers `{ ok: true, value: null }`; an output field
// with no value is `null`, never missing; an optional input field may be
// left out or set to null, with the same meaning. Binary data (a QR code)
// crosses as unpadded base64url text, never as a `Uint8Array`.
//
// What is deliberately not here, and why, is listed in README.md ("What the
// port does not offer"): key backup, key export and import, history sharing,
// dehydrated devices, QR login, forwarded room keys, libolm migration and
// attachment encryption.
/** Dropped events named per sync (the counts are always complete). */
export const MAX_DROP_DETAILS = 32;
/** The names of the port's methods, for the worker protocol. */
export const PORT_METHODS = [
    "open",
    "close",
    "destroy",
    "health",
    "recreate",
    "receiveSync",
    "flushRequests",
    "setRoomEncryption",
    "roomSupport",
    "prepareRoom",
    "encryptRoomEvent",
    "discardRoomKey",
    "setRefusedUsers",
    "decryptRoomEvent",
    "userDevices",
    "identityState",
    "acknowledgeIdentityChange",
    "withdrawVerification",
    "crossSigningStatus",
    "bootstrapCrossSigning",
    "startVerification",
    "acceptVerification",
    "startSas",
    "acceptSas",
    "confirmSas",
    "rejectSas",
    "cancelVerification",
    "showQrCode",
    "scanQrCode",
    "confirmQrScanned",
    "verification",
    "verifications",
    "prekeyHealth",
    "retireAfterRestore",
    "takeEvents",
];
/**
 * The gate while this device's identity is not accepted (`heldIdentity`
 * "unaccepted": the machine holds identity keys it made, and the server
 * has not been seen to hold them): what each port method may do then. One
 * row per method; the driver refuses every method whose row is not
 * "allowed" (and any method with no row) with `own-identity-not-ready`
 * (`identity-not-accepted`), before it reaches the machine or the
 * transport. Nothing may sign, trust, send room keys or upload on behalf
 * of an identity nobody else has.
 */
export const UNACCEPTED_IDENTITY_POLICY = {
    // Lifecycle: the store must stay usable and removable.
    open: "allowed",
    close: "allowed",
    destroy: "allowed",
    health: "allowed",
    recreate: "allowed",
    // Receiving goes on (room keys, the device lists); the request loop does not send signature uploads.
    receiveSync: "allowed",
    flushRequests: "allowed",
    // Local room settings: no signature, no upload.
    setRoomEncryption: "allowed",
    roomSupport: "allowed",
    // Sending shares room keys from a device whose identity the server does not hold: no recipient could
    // trust it, so the message would be unreadable for good. Refused; the UI keeps the message.
    prepareRoom: "refused",
    encryptRoomEvent: "refused",
    // Local session invalidation and local refusal policy: nothing signed or sent.
    discardRoomKey: "allowed",
    setRefusedUsers: "allowed",
    // Reading signs nothing.
    decryptRoomEvent: "allowed",
    userDevices: "allowed",
    identityState: "allowed",
    // Trust decisions about others are made with our identity: refused.
    acknowledgeIdentityChange: "refused",
    withdrawVerification: "refused",
    crossSigningStatus: "allowed",
    // The way forward: uploads the keys held (the same keys, never a second identity).
    bootstrapCrossSigning: "allowed",
    // A verification ends in a signature made with keys the server does not hold: refused, every step.
    startVerification: "refused",
    acceptVerification: "refused",
    startSas: "refused",
    acceptSas: "refused",
    confirmSas: "refused",
    showQrCode: "refused",
    scanQrCode: "refused",
    confirmQrScanned: "refused",
    // Ending one signs nothing.
    rejectSas: "allowed",
    cancelVerification: "allowed",
    verification: "allowed",
    verifications: "allowed",
    prekeyHealth: "allowed",
    // Uploads keys of this device: it waits until the identity is accepted.
    retireAfterRestore: "refused",
    takeEvents: "allowed",
};
export const ok = (value) => ({ ok: true, value });
export const err = (error) => ({ ok: false, error });
