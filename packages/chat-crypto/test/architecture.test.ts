// The package's shape, checked from its source: only src/wasm/ reaches the
// binding, and it calls none of the binding's "must not expose" APIs; the
// main and `wasm` entry points never import the test double. Comments are
// stripped before matching, so the documentation may name what the code
// must not call. A control sample shows the scanner finds each pattern.
//
// Two more locks on the binding's surface: the members declared in
// wasm/binding.ts are exactly the list below (adding one is a reviewed
// change to this test), and src/wasm/ has no escape hatch around those
// declarations (`any`, a cast through `unknown`, a computed member, eval).

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../src/", import.meta.url));

function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
}

/** Source without comments (line and block), strings kept. */
function code(text: string): string {
    return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** What WasmCrypto must never call (packages/matrix-crypto/README.md, the binding's rules; this package's README). */
const FORBIDDEN: [string, RegExp][] = [
    ["upstream's raw room encryption and decryption", /\bm\.(encryptRoomEvent|encryptStateEvent|decryptRoomEvent)\s*\(/],
    ["upstream's room settings (not the hybrid call)", /\b(setRoomSettings|getRoomSettings)\b/],
    ["libolm migration", /\b(Migration|PickledInboundGroupSession|PickledSession|migrateBaseData|migrateOlmSessions|migrateMegolmSessions)\b/],
    ["key export, import and backup", /\b(exportRoomKeys|importRoomKeys|importExportedRoomKeys|importBackedUpRoomKeys|BackupDecryptionKey|enableBackupV1|backupRoomKeys|saveBackupDecryptionKey|getBackupKeys|verifyBackup)\b/],
    ["secrets bundles", /\b(exportSecretsBundle|importSecretsBundle|SecretsBundle)\b/],
    ["dehydrated devices", /\b(dehydratedDevices|DehydratedDevice|rehydrate)\b/],
    ["history sharing", /\b(buildRoomKeyBundle|shareRoomKeyBundleData|receiveRoomKeyBundle|RoomKeyBundle)\b/],
    // QR verification (generateQrCode, scanQrCode, QrCodeScan, Qr) is permitted; QR login is not.
    ["QR login", /\b(QrCodeData|QrCodeIntent|QrCodeMode|loginWithQrCode|newMsc4388|Rendezvous\w*|QrLogin\w*)\b/],
    ["forwarded room keys and key requests", /\b(forwardedRoomKey|ForwardedRoomKey|requestRoomKey|queryKeysForSession)\b/],
    ["callbacks into JavaScript", /\bregister\w*Callback\b/],
];

/**
 * The binding's bootstrap flag makes a new identity inside the live machine
 * (docs/staged-identity-reset.md). In src/wasm/ (the only code that reaches
 * the binding), `bootstrapCrossSigning` may appear only as WasmCore's own
 * method and the one exact call (with its label) with the literal `false`:
 * any other reference (another argument, `.call`, `?.`, parentheses, an
 * alias) is reported.
 */
const BOOTSTRAP_ALLOWED = [/async bootstrapCrossSigning\(\): Promise<CoreBootstrap>/g, /this\.call\("bootstrapCrossSigning", \(\) => this\.m\.bootstrapCrossSigning\(false\)\)/g];
function bootstrapReferences(text: string): number {
    let c = code(text);
    for (const re of BOOTSTRAP_ALLOWED) c = c.replace(re, "");
    return (c.match(/bootstrapCrossSigning/g) ?? []).length;
}

function violations(text: string): string[] {
    const c = code(text);
    return FORBIDDEN.filter(([, re]) => re.test(c)).map(([name]) => name);
}

/** Every member the binding types declare, per interface: the binding surface this package can reach. */
const DECLARED: Record<string, string[]> = {
    BindingUserId: ["toString"],
    BindingRoomId: ["toString", "free"],
    BindingRequest: ["id", "type", "body", "event_type", "txn_id", "room_id"],
    BindingProcessedToDevice: ["type", "rawEvent", "encryptionInfo"],
    BindingEmoji: ["symbol", "description"],
    BindingSas: ["accept", "canBePresented", "cancelInfo", "cancelWithCode", "cancel", "confirm", "emoji", "hasBeenAccepted", "haveWeConfirmed", "isCancelled", "isDone", "weStarted", "flowId"],
    BindingQr: ["cancel", "cancelWithCode", "cancelInfo", "confirmScanning", "hasBeenScanned", "isCancelled", "isDone", "reciprocate", "reciprocated", "state", "toBytes", "weStarted", "flowId"],
    BindingVerificationRequest: ["acceptWithMethods", "cancel", "generateQrCode", "getVerification", "scanQrCode", "isCancelled", "isDone", "phase", "startSas", "weStarted", "cancelInfo", "flowId", "otherDeviceId", "otherUserId"],
    BindingDevice: ["deviceId", "displayName", "isCrossSignedByOwner", "isVerified", "isBlacklisted", "isDeleted", "requestVerification"],
    BindingIdentity: ["hasVerificationViolation", "isVerified", "wasPreviouslyVerified", "withdrawVerification", "identityNeedsUserApproval", "pinCurrentMasterKey", "requestVerification", "masterKey"],
    BindingMachine: [
        "bootstrapCrossSigning", "close", "crossSigningStatus", "getDevice", "getIdentity", "getMissingSessions", "getUserDevices", "getVerificationRequest",
        "getVerification", "invalidateGroupSession", "markRequestAsSent", "outgoingRequests", "queryKeysForUsers", "receiveSyncChanges", "requestMissingSecretsIfNeeded", "shareRoomKey",
        "updateTrackedUsers", "identityKeys",
    ],
    HybridDecrypted: ["decrypted", "algorithm", "trust", "shieldStrict", "shieldLax", "sessionId", "messageIndex"],
    HybridBinding: [
        "initAsync", "OlmMachine", "UserId", "DeviceId", "RoomId", "DeviceLists", "EncryptionSettings", "DecryptionSettings", "RequestType", "ProcessedToDeviceEventType",
        "VerificationMethod", "QrState", "QrCodeScan", "VerificationRequestPhase", "TrustRequirement", "hybridModuleHealthy", "hybridPrekeyHealth", "hybridRetireAfterRestore",
        "hybridRoomAlgorithm", "hybridEncryptionAlgorithm", "hybridSetRoomEncryption", "hybridGetRoomEncryption", "encryptRoomEventChecked", "decryptRoomEventChecked",
    ],
};

/** The members each interface in a declarations file declares (four-space indented lines of its body). */
function declared(text: string): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const m of code(text).matchAll(/export interface (\w+)\s*\{([\s\S]*?)\n\}/g)) {
        const [, name, body] = m as unknown as [string, string, string];
        out[name] = [...body.matchAll(/^ {4}(?:readonly )?(\w+)\??\s*[(:<]/gm)].map((x) => x[1] as string);
    }
    return out;
}

/** Ways around the declared types. */
const ESCAPES: [string, RegExp][] = [
    ["any", /\bany\b/],
    ["a cast through unknown", /as unknown as/],
    ["a computed member of the binding or a machine", /\b(b|this\.b|this\.m|m|binding|machine)\s*\[/],
    ["reflection or eval", /\b(Reflect\.\w+|eval|Function)\s*\(/],
];

const escapes = (text: string) => ESCAPES.filter(([, re]) => re.test(code(text))).map(([name]) => name);

describe("the binding's surface", () => {
    test("wasm/binding.ts declares exactly the members listed here", () => {
        assert.deepEqual(declared(readFileSync(join(src, "wasm/binding.ts"), "utf8")), DECLARED);
    });

    test("src/wasm/ has no escape hatch around those declarations", () => {
        for (const f of files(join(src, "wasm"))) assert.deepEqual(escapes(readFileSync(f, "utf8")), [], relative(src, f));
    });

    test("the control: the scanners find a new member and each escape hatch", () => {
        const added = declared("export interface BindingMachine {\n    exportRoomKeys(): Promise<string>;\n    readonly flowId: string;\n}");
        assert.deepEqual(added, { BindingMachine: ["exportRoomKeys", "flowId"] });
        const sample = ["const x = b as any;", "const y = m as unknown as Other;", "this.m[\"exportRoomKeys\"]();", "Reflect.get(b, name);"].join("\n");
        assert.deepEqual(escapes(sample), ESCAPES.map(([name]) => name));
    });
});

describe("only src/wasm/ touches the binding, and only its permitted calls", () => {
    const all = files(src);

    test("no file outside src/wasm/ imports from it, except the wasm entry's own files", () => {
        for (const f of all) {
            const rel = relative(src, f);
            if (rel.startsWith("wasm/")) continue;
            assert.doesNotMatch(code(readFileSync(f, "utf8")), /from\s+["'][^"']*\/wasm\//, `${rel} imports the wasm layer`);
            assert.doesNotMatch(code(readFileSync(f, "utf8")), /hybrid-crypto-wasm|matrix-crypto\/target/, `${rel} names the binding`);
        }
    });

    test("nothing in the package imports the binding by path (it is handed in)", () => {
        for (const f of all) assert.doesNotMatch(code(readFileSync(f, "utf8")), /import\s*\(?\s*["'][^"']*(hybrid-crypto-wasm|binding-pkg)/, relative(src, f));
    });

    test("no forbidden call anywhere in the source", () => {
        for (const f of all) assert.deepEqual(violations(readFileSync(f, "utf8")), [], relative(src, f));
    });

    test("the binding's bootstrap is reached only by the exact call with false", () => {
        const wasm = all.filter((f) => relative(src, f).startsWith("wasm/") && relative(src, f) !== "wasm/binding.ts");
        for (const f of wasm) assert.equal(bootstrapReferences(readFileSync(f, "utf8")), 0, relative(src, f));
        assert.match(code(readFileSync(join(src, "wasm/core.ts"), "utf8")), /this\.m\.bootstrapCrossSigning\(false\)/, "the one call is there");
    });

    test("the control: every other form of reaching the binding's bootstrap is reported", () => {
        for (const slip of [
            "this.m.bootstrapCrossSigning(true);",
            "this.m.bootstrapCrossSigning.call(this.m, true);",
            "(this.m).bootstrapCrossSigning(true);",
            "this.m?.bootstrapCrossSigning(true);",
            "const f = this.m.bootstrapCrossSigning; f(true);",
            "this.m.bootstrapCrossSigning(reset);",
            "this.m.bootstrapCrossSigning();",
            "this.m[\"bootstrapCrossSigning\"](true);",
        ]) assert.ok(bootstrapReferences(slip) > 0, slip);
        const allowed = 'async bootstrapCrossSigning(): Promise<CoreBootstrap> { return this.call("bootstrapCrossSigning", () => this.m.bootstrapCrossSigning(false)); } // m.bootstrapCrossSigning(true) in a comment';
        assert.equal(bootstrapReferences(allowed), 0);
    });

    test("force: true appears once, behind the driver's decision", () => {
        const hits = all.flatMap((f) => (code(readFileSync(f, "utf8")).match(/force:\s*true/g) ?? []).map(() => relative(src, f)));
        assert.deepEqual(hits, ["wasm/core.ts"]);
        assert.match(code(readFileSync(join(src, "wasm/core.ts"), "utf8")), /force \? \{ force: true \} : undefined/);
    });

    test("the main and wasm entry points never import the test double", () => {
        for (const f of all) {
            const rel = relative(src, f);
            if (rel.startsWith("testing/")) continue;
            assert.doesNotMatch(code(readFileSync(f, "utf8")), /from\s+["'][^"']*testing\//, `${rel} imports the test double`);
        }
    });

    test("browser entry points never import Node built-ins or the native layer", () => {
        for (const f of all) {
            const rel = relative(src, f);
            if (rel.startsWith("native/")) continue;
            assert.doesNotMatch(code(readFileSync(f, "utf8")), /from\s+["']node:/, `${rel} imports node:*`);
            assert.doesNotMatch(code(readFileSync(f, "utf8")), /from\s+["'][^"']*\/native\//, `${rel} imports the native layer`);
        }
    });

    test("the control: the scanner finds each pattern in a sample, and ignores it in comments", () => {
        const sample = [
            "machine.m.encryptRoomEvent(room, type, content);",
            "this.m.setRoomSettings(room, settings);",
            "new b.Migration();",
            "await this.m.exportRoomKeys(() => true);",
            "b.exportSecretsBundle();",
            "this.m.dehydratedDevices();",
            "this.m.buildRoomKeyBundle(room);",
            "b.QrCodeData.fromBytes(bytes);",
            "this.m.requestRoomKey(event, room);",
            "this.m.registerRoomKeyUpdatedCallback(f);",
        ].join("\n");
        assert.deepEqual(violations(sample), FORBIDDEN.map(([name]) => name));
        assert.deepEqual(violations(`// m.encryptRoomEvent( is named here\n/* setRoomSettings */`), []);
    });
});

describe("the Node binding tests check the build first", () => {
    test("loadBinding() refuses a build folder that binding.sh --check refuses, naming the script that rebuilds it", async () => {
        const { mkdtempSync, rmSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { spawnSync } = await import("node:child_process");
        const empty = mkdtempSync(join(tmpdir(), "chat-crypto-no-build-"));
        try {
            const parties = new URL("./support/parties.ts", import.meta.url).href;
            const r = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `import { loadBinding } from ${JSON.stringify(parties)}; try { await loadBinding(); console.log("loaded"); } catch (e) { console.log("refused:", e.message); }`], {
                encoding: "utf8",
                env: { ...process.env, HYBRID_BINDING_PKG: empty, HYBRID_BINDING_PKG_ANY: "" },
            });
            assert.match(r.stdout, /^refused: .*wasm-binding\/build\.sh/m, r.stdout + r.stderr);
        } finally {
            rmSync(empty, { recursive: true, force: true });
        }
    });
});
