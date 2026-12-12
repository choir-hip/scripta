// @vitest-environment node
//
// scripts/copy-chat-crypto.mjs (the release's hash-checked copy) and
// scripts/check-chat-crypto-unloaded.mjs (nothing in the build loads it),
// each against a small fixture in a temporary folder, and the copy script
// once against the real checked-in release.
import { createHash } from "node:crypto";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANIFEST, checkRelease, copyChatCrypto } from "../../scripts/copy-chat-crypto.mjs";
import { findCryptoInBuild } from "../../scripts/check-chat-crypto-unloaded.mjs";

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

const FIXTURE: Record<string, string> = {
    "THIRD-PARTY-NOTICES.txt": "the crates and their licences\n",
    "binding/LICENSE": "Apache-2.0\n",
    "binding/NOTICE": "notice\n",
    "binding/index.mjs": "export const initAsync = () => {};\n",
    "binding/pkg/module_bg.wasm": "\0asm-ish bytes",
    "js/index.js": "export {};\n",
};

let tmp: string;
let release: string;
let vendor: string;
let notices: string;

function manifestFor(files: Record<string, string>, extra: Record<string, unknown> = {}) {
    return {
        format: 2,
        build: { clean: true },
        files: Object.fromEntries(
            Object.entries(files).map(([path, text]) => [path, { sha256: sha256(text), size: Buffer.byteLength(text) }]),
        ),
        ...extra,
    };
}

function writeRelease(files = FIXTURE, manifest: unknown = manifestFor(files)) {
    rmSync(release, { recursive: true, force: true });
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(release, path)), { recursive: true });
        writeFileSync(join(release, path), text);
    }
    writeFileSync(join(release, MANIFEST), JSON.stringify(manifest));
}

function listAll(dir: string): string[] {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
        .sort();
}

function copy() {
    return copyChatCrypto({ release, vendor, notices });
}

beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "chat-crypto-copy-test-"));
    release = join(tmp, "release");
    vendor = join(tmp, "frontend", "src", "vendor", "chat-crypto");
    notices = join(tmp, "frontend", "public", "licences", "chat-crypto");
    writeRelease();
});

afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
});

describe("copy-chat-crypto", () => {
    it("copies every listed file and the manifest, and serves the notices under their names", () => {
        const result = copy();
        expect(result).toMatchObject({ ok: true, problems: [], copied: true, files: 6 });
        expect(listAll(vendor)).toEqual([...Object.keys(FIXTURE), MANIFEST].sort());
        for (const [path, text] of Object.entries(FIXTURE)) expect(readFileSync(join(vendor, path), "utf8")).toBe(text);
        expect(listAll(notices)).toEqual(["LICENSE.txt", "NOTICE.txt", "THIRD-PARTY-NOTICES.txt"]);
        expect(readFileSync(join(notices, "LICENSE.txt"), "utf8")).toBe(FIXTURE["binding/LICENSE"]);
    });

    it("is idempotent, leaves a matching copy alone, and removes stale files from an earlier copy", () => {
        expect(copy().copied).toBe(true);
        expect(copy()).toMatchObject({ ok: true, copied: false });
        writeFileSync(join(vendor, "js", "stale.js"), "old");
        writeFileSync(join(notices, "OLD.txt"), "old");
        expect(copy()).toMatchObject({ ok: true, copied: true });
        expect(existsSync(join(vendor, "js", "stale.js"))).toBe(false);
        expect(existsSync(join(notices, "OLD.txt"))).toBe(false);
        // A changed byte in the copy (not the release) is copied over again.
        writeFileSync(join(vendor, "js", "index.js"), "tampered");
        expect(copy().copied).toBe(true);
        expect(readFileSync(join(vendor, "js", "index.js"), "utf8")).toBe(FIXTURE["js/index.js"]);
    });

    it("never modifies the release", () => {
        const before = listAll(release).map((p) => [p, sha256(readFileSync(join(release, p)))]);
        copy();
        writeFileSync(join(release, "binding", "index.mjs"), "tampered");
        copy();
        writeRelease();
        expect(listAll(release).map((p) => [p, sha256(readFileSync(join(release, p)))])).toEqual(before);
    });

    // Each case breaks the release after a good copy, which must then go.
    const refuses = (expected: RegExp) => {
        const result = copy();
        expect(result.ok).toBe(false);
        expect(result.problems.join("\n")).toMatch(expected);
        // Nothing left behind for `next dev` to serve.
        expect(existsSync(vendor)).toBe(false);
        expect(existsSync(notices)).toBe(false);
    };

    it("refuses a tampered byte", () => {
        expect(copy().ok).toBe(true);
        const wasm = join(release, "binding/pkg/module_bg.wasm");
        const bytes = readFileSync(wasm);
        bytes[2] ^= 1;
        writeFileSync(wasm, bytes);
        refuses(/sha256 differs: binding\/pkg\/module_bg\.wasm/);
    });

    it("refuses a wrong size", () => {
        expect(copy().ok).toBe(true);
        appendFileSync(join(release, "js/index.js"), "x");
        refuses(/size differs: js\/index\.js \(manifest 11 B, file 12 B\)/);
    });

    it("refuses a missing file", () => {
        expect(copy().ok).toBe(true);
        rmSync(join(release, "binding/NOTICE"));
        refuses(/missing: binding\/NOTICE/);
    });

    it("refuses a file the manifest does not list", () => {
        expect(copy().ok).toBe(true);
        writeFileSync(join(release, "js", "extra.js"), "");
        refuses(/not in the manifest: js\/extra\.js/);
    });

    it("refuses manifest paths that leave the release, and other malformed paths", () => {
        for (const path of ["../outside.txt", "js/../../outside.txt", "/etc/passwd", "js//index.js", "./js/index.js", "js\\index.js", "C:/x"]) {
            writeRelease(FIXTURE, {
                ...manifestFor(FIXTURE),
                files: { ...manifestFor(FIXTURE).files, [path]: { sha256: sha256(""), size: 0 } },
            });
            const result = copy();
            expect(result.ok, path).toBe(false);
            expect(result.problems.join("\n"), path).toMatch(/not a path inside the release/);
        }
        expect(existsSync(vendor)).toBe(false);
        expect(existsSync(join(tmp, "outside.txt"))).toBe(false);
    });

    it("refuses symbolic links, to a file or a folder, listed or not", () => {
        expect(copy().ok).toBe(true);
        const outside = join(tmp, "outside.js");
        writeFileSync(outside, FIXTURE["js/index.js"]);
        rmSync(join(release, "js/index.js"));
        symlinkSync(outside, join(release, "js/index.js"));
        refuses(/a symbolic link: js\/index\.js/);

        writeRelease();
        expect(copy().ok).toBe(true);
        mkdirSync(join(tmp, "elsewhere"));
        symlinkSync(join(tmp, "elsewhere"), join(release, "linked-dir"));
        refuses(/a symbolic link: linked-dir/);
    });

    it("refuses a test double, a release not from a clean build, and a manifest of another format", () => {
        expect(copy().ok).toBe(true);
        const withTesting = { ...FIXTURE, "js/testing/index.js": "export class FakeCrypto {}\n" };
        writeRelease(withTesting);
        refuses(/a test double in the release: js\/testing\/index\.js/);

        writeRelease(FIXTURE, manifestFor(FIXTURE, { build: { clean: false } }));
        refuses(/does not record a clean build/);

        writeRelease(FIXTURE, manifestFor(FIXTURE, { format: 1 }));
        refuses(/has format 1/);

        writeFileSync(join(release, MANIFEST), "{");
        refuses(/is not JSON/);

        const { "binding/NOTICE": _notice, ...withoutNotice } = FIXTURE;
        void _notice;
        writeRelease(withoutNotice);
        refuses(/does not list the notice binding\/NOTICE/);
    });

    it("refuses a target that is the release or inside it", () => {
        expect(() => copyChatCrypto({ release, vendor: join(release, "copy"), notices })).toThrow(/apart from the release/);
        expect(() => copyChatCrypto({ release, vendor, notices: release })).toThrow(/apart from the release/);
        expect(listAll(release)).toEqual([...Object.keys(FIXTURE), MANIFEST].sort());
    });

    it("accepts the checked-in release, with no test double and every notice", () => {
        const real = join(__dirname, "../../../packages/chat-crypto/release");
        const checked = checkRelease(real);
        expect(checked.problems).toEqual([]);
        const paths = [...checked.bytes!.keys()];
        expect(paths.some((p: string) => p.startsWith("js/testing"))).toBe(false);
        expect(paths).toEqual(expect.arrayContaining(["THIRD-PARTY-NOTICES.txt", "binding/LICENSE", "binding/NOTICE", "binding/pkg/matrix_sdk_crypto_wasm_bg.wasm", "js/worker-protocol/index.js"]));
    });
});

describe("check-chat-crypto-unloaded", () => {
    let next: string;
    beforeEach(() => {
        next = join(tmp, ".next");
        mkdirSync(join(next, "static", "chunks"), { recursive: true });
        mkdirSync(join(next, "server", "app"), { recursive: true });
        mkdirSync(join(next, "cache"), { recursive: true });
        writeFileSync(join(next, "static", "chunks", "page.js"), "console.log('a page')");
        writeFileSync(join(next, "server", "app", "page.js"), "export {}");
        // The build cache sees every module and is never served.
        writeFileSync(join(next, "cache", "x.js"), "chat-crypto.forbid-test-doubles chat_crypto_test_double");
    });

    it("passes a build without the crypto", () => {
        expect(findCryptoInBuild(next)).toEqual([]);
    });

    it("finds the worker or the .wasm in a browser asset, by content or by name", () => {
        writeFileSync(join(next, "static", "chunks", "w.js"), 'Symbol.for("chat-crypto.forbid-test-doubles")');
        mkdirSync(join(next, "static", "media"));
        writeFileSync(join(next, "static", "media", "matrix_sdk_crypto_wasm_bg.abc.wasm"), "\0asm");
        writeFileSync(join(next, "static", "media", "crypto.worker.abc.ts"), "");
        expect(findCryptoInBuild(next)).toEqual(
            expect.arrayContaining([
                { file: "static/chunks/w.js", marker: "chat-crypto.forbid-test-doubles" },
                { file: "static/media/matrix_sdk_crypto_wasm_bg.abc.wasm", marker: "matrix_sdk_crypto_wasm" },
                { file: "static/media/crypto.worker.abc.ts", marker: "crypto.worker" },
            ]),
        );
    });

    it("finds the test double anywhere in the build, server files included", () => {
        writeFileSync(join(next, "server", "app", "page.js"), '{"chat_crypto_test_double_NOT_ENCRYPTED":1}');
        expect(findCryptoInBuild(next)).toEqual([{ file: "server/app/page.js", marker: "chat_crypto_test_double" }]);
    });

    it("refuses a folder that is not a build", () => {
        expect(() => findCryptoInBuild(join(tmp, "nothing"))).toThrow(/no build/);
    });
});
