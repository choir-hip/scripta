// The machine the driver runs on: the crypto module's operations, one for
// one, as plain data. `WasmCore` (wasm/) implements it over the WebAssembly
// binding and is the only code that touches the binding; a native plugin
// can implement it over the FFI binding and reuse the driver (README, "How
// S5, S6, S7 and S8 use it"). It keeps no caller rule: the driver (driver.ts) does.
//
// A core reports failure by throwing a `CoreError` with a `CoreErrorCode`;
// anything else it throws is treated as `failed`. A core's messages are for
// logs inside the driver only: the driver never hands them to the client,
// since a binding's text could quote what it was given.
export class CoreError extends Error {
    code;
    withheldCode;
    constructor(code, message, withheldCode = null) {
        super(message);
        this.name = "CoreError";
        this.code = code;
        this.withheldCode = withheldCode;
    }
}
