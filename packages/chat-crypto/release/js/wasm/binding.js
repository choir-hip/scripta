// The part of the built `hybrid-crypto-wasm` module this package uses, as a
// structural type. The module itself is handed to `WasmCrypto` by the caller
// (S3.7f wires the checked-in build; tests pass the release build from the
// machine's shared build folder, which binding.sh prints): nothing here imports it by
// path. Anything the binding exports that is not named here is unreachable
// through this package, by construction: in particular upstream's raw
// encryptRoomEvent / encryptStateEvent / decryptRoomEvent, setRoomSettings /
// getRoomSettings, Migration, PickledInboundGroupSession, the key import,
// export and backup calls, secrets bundles, dehydrated devices, history
// bundles, QR login (QrCodeData, QrCodeIntent, Rendezvous) and the
// register*Callback calls (README, "What the port does not offer, and
// why"; test/architecture.test.ts checks the source).
export {};
