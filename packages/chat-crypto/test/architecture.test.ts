// The package's shape, checked from its source: only src/wasm/ reaches the
// binding, and it calls none of the binding's "must not expose" APIs; the
// main and `wasm` entry points never import the test double. Comments are
// stripped before matching, so the documentation may name what the code
// must not call. A control sample shows the scanner finds each pattern.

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
    ["QR login and QR verification", /\b(QrCode|QrCodeScan|generateQrCode|scanQrCode|loginWithQrCode|Qr\b)/],
    ["forwarded room keys and key requests", /\b(forwardedRoomKey|ForwardedRoomKey|requestRoomKey|queryKeysForSession)\b/],
    ["callbacks into JavaScript", /\bregister\w*Callback\b/],
];

function violations(text: string): string[] {
    const c = code(text);
    return FORBIDDEN.filter(([, re]) => re.test(c)).map(([name]) => name);
}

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

    test("the control: the scanner finds each pattern in a sample, and ignores it in comments", () => {
        const sample = [
            "machine.m.encryptRoomEvent(room, type, content);",
            "this.m.setRoomSettings(room, settings);",
            "new b.Migration();",
            "await this.m.exportRoomKeys(() => true);",
            "b.exportSecretsBundle();",
            "this.m.dehydratedDevices();",
            "this.m.buildRoomKeyBundle(room);",
            "this.m.generateQrCode();",
            "this.m.requestRoomKey(event, room);",
            "this.m.registerRoomKeyUpdatedCallback(f);",
        ].join("\n");
        assert.deepEqual(violations(sample), FORBIDDEN.map(([name]) => name));
        assert.deepEqual(violations(`// m.encryptRoomEvent( is named here\n/* setRoomSettings */`), []);
    });
});
