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
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANIFEST, MAX_FILES, MAX_MANIFEST_BYTES, checkRelease, copyChatCrypto, duplicateKeys } from "../../scripts/copy-chat-crypto.mjs";
import { WORKER_MARKERS, findCryptoInBuild } from "../../scripts/check-chat-crypto-unloaded.mjs";

const CHECK_SCRIPT = join(__dirname, "../../scripts/check-chat-crypto-unloaded.mjs");
const runCheck = (dir: string) => {
    try {
        execFileSync(process.execPath, [CHECK_SCRIPT, dir], { stdio: "pipe" });
        return 0;
    } catch (error) {
        return (error as { status: number }).status;
    }
};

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
    return copyChatCrypto({ release, vendor, notices, root: join(tmp, "frontend") });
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
        expect(() => copyChatCrypto({ release, vendor: join(release, "copy"), notices, root: tmp })).toThrow(/apart from the release/);
        expect(() => copyChatCrypto({ release, vendor, notices: release, root: tmp })).toThrow(/apart from the release/);
        // The same release reached through a link is still the release.
        symlinkSync(release, join(tmp, "release-link"));
        expect(() => copyChatCrypto({ release: join(tmp, "release-link"), vendor: join(release, "copy"), notices, root: tmp })).toThrow(/apart from the release/);
        expect(listAll(release)).toEqual([...Object.keys(FIXTURE), MANIFEST].sort());
    });

    it("refuses a target reached through a symbolic link at or below the root, and one outside the root", () => {
        const front = join(tmp, "frontend");
        const elsewhere = join(tmp, "elsewhere");
        mkdirSync(join(front, "src"), { recursive: true });
        mkdirSync(elsewhere);
        // A link in the middle of the path (src/vendor -> elsewhere): the copy would land outside.
        symlinkSync(elsewhere, join(front, "src", "vendor"));
        expect(() => copy()).toThrow(/a symbolic link on the way to the target: .*src\/vendor$/);
        expect(readdirSync(elsewhere)).toEqual([]);
        rmSync(join(front, "src", "vendor"));
        // The target itself a link.
        mkdirSync(join(front, "src", "vendor"));
        symlinkSync(elsewhere, vendor);
        expect(() => copy()).toThrow(/a symbolic link on the way to the target/);
        expect(readdirSync(elsewhere)).toEqual([]);
        rmSync(vendor);
        // A file where a folder on the way should be.
        writeFileSync(join(front, "public"), "not a folder");
        expect(() => copy()).toThrow(/not a folder on the way to the target: .*frontend\/public$/);
        rmSync(join(front, "public"));
        // Outside the root, lexically.
        expect(() => copyChatCrypto({ release, vendor: join(tmp, "out"), notices, root: front })).toThrow(/must be inside/);
        // A link above the root is allowed (macOS's /var is one): the root's real path is used.
        symlinkSync(front, join(tmp, "front-link"));
        expect(
            copyChatCrypto({
                release,
                vendor: join(tmp, "front-link", "src", "vendor", "chat-crypto"),
                notices: join(tmp, "front-link", "public", "licences", "chat-crypto"),
                root: join(tmp, "front-link"),
            }).ok,
        ).toBe(true);
        expect(readdirSync(elsewhere)).toEqual([]);
    });

    it("refuses a symbolic-link release folder or manifest, and a manifest that is not a regular file", () => {
        symlinkSync(release, join(tmp, "release-link"));
        expect(checkRelease(join(tmp, "release-link")).problems).toEqual([`the release folder is a symbolic link: ${join(tmp, "release-link")}`]);

        const manifest = join(release, MANIFEST);
        const real = join(tmp, "manifest.json");
        writeFileSync(real, readFileSync(manifest));
        rmSync(manifest);
        symlinkSync(real, manifest);
        expect(checkRelease(release).problems).toEqual([`a symbolic link: ${MANIFEST}`]);

        rmSync(manifest);
        mkdirSync(manifest);
        expect(checkRelease(release).problems).toEqual([`not a regular file: ${MANIFEST}`]);
    });

    it("refuses a manifest that lists itself", () => {
        const m = manifestFor(FIXTURE);
        writeRelease(FIXTURE, { ...m, files: { ...m.files, [MANIFEST]: { sha256: sha256(""), size: 0 } } });
        expect(copy().problems.join("\n")).toMatch(/not a path inside the release \(the manifest listing itself\)/);
    });

    it("refuses a FIFO or other non-regular file, listed or not", () => {
        expect(copy().ok).toBe(true);
        execFileSync("mkfifo", [join(release, "js", "pipe")]);
        refuses(/not a regular file: js\/pipe/);
        const m = manifestFor(FIXTURE);
        writeRelease(FIXTURE, { ...m, files: { ...m.files, "js/pipe": { sha256: sha256(""), size: 0 } } });
        execFileSync("mkfifo", [join(release, "js", "pipe")]);
        refuses(/not a regular file: js\/pipe/);
    });

    it("refuses a key twice in the manifest, and a file listed twice under another case or Unicode form", () => {
        expect(copy().ok).toBe(true);
        const text = JSON.stringify(manifestFor(FIXTURE));
        const entry = `"js/index.js":{"sha256":"${sha256("other")}","size":5}`;
        // JSON.parse would keep only the second "js/index.js".
        writeFileSync(join(release, MANIFEST), text.replace('"files":{', `"files":{${entry},`));
        refuses(/a key twice in release-manifest\.json: files › js\/index\.js/);

        writeFileSync(join(release, MANIFEST), text.replace('"format":2', '"format":2,"format":2'));
        refuses(/a key twice in release-manifest\.json: \(top\) › format/);

        const m = manifestFor(FIXTURE);
        writeRelease(FIXTURE, { ...m, files: { ...m.files, "JS/index.js": m.files["js/index.js"] } });
        refuses(/a file listed twice \(differing only in case or Unicode form\): js\/index\.js and JS\/index\.js/);

        const cafe = { ...FIXTURE, "js/caf\u00e9.js": "x" };
        const mc = manifestFor(cafe);
        writeRelease(cafe, { ...mc, files: { ...mc.files, "js/cafe\u0301.js": mc.files["js/caf\u00e9.js"] } });
        refuses(/a file listed twice/);
    });

    it("finds duplicate keys at any depth and nowhere else", () => {
        expect(duplicateKeys('{"a":1,"b":{"c":2,"c":3},"d":[{"e":1,"e":2}],"s":"\\"a\\":1,\\"a\\":2"}')).toEqual(["b › c", "d[] › e"]);
        expect(duplicateKeys('{"a":{"x":1},"b":{"x":1},"c":["x","x"]}')).toEqual([]);
    });

    it("refuses a test double whatever its case", () => {
        expect(copy().ok).toBe(true);
        for (const path of ["js/Testing/index.js", "JS/TESTING/fake-core.js", "js/testing"]) {
            const files = { ...FIXTURE, [path]: "x" };
            writeRelease(files);
            refuses(new RegExp(`a test double in the release: ${path.replace(/\//g, "\\/")}`));
        }
    });

    it("refuses an oversized manifest or one listing too many files, unread", () => {
        expect(copy().ok).toBe(true);
        writeFileSync(join(release, MANIFEST), " ".repeat(MAX_MANIFEST_BYTES + 1));
        refuses(new RegExp(`larger than ${MAX_MANIFEST_BYTES} bytes`));
        const m = manifestFor(FIXTURE);
        const many = Object.fromEntries(Array.from({ length: MAX_FILES + 1 }, (_, i) => [`js/f${i}.js`, { sha256: sha256(""), size: 0 }]));
        writeRelease(FIXTURE, { ...m, files: { ...m.files, ...many } });
        refuses(new RegExp(`lists more than ${MAX_FILES} files`));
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

    it("finds the worker protocol, which carries no other marker, by its own messages", () => {
        const vendored = join(__dirname, "../vendor/chat-crypto/js/worker-protocol/index.js");
        const protocol = existsSync(vendored)
            ? readFileSync(vendored, "utf8")
            : readFileSync(join(__dirname, "../../../packages/chat-crypto/release/js/worker-protocol/index.js"), "utf8");
        // Every protocol marker is really in the protocol's code, so a bundle of it is found.
        for (const marker of WORKER_MARKERS.filter((m) => /protocol versions|malformed/.test(m))) expect(protocol).toContain(marker);
        writeFileSync(join(next, "static", "chunks", "p.js"), protocol);
        expect(findCryptoInBuild(next).map((f) => f.marker)).toEqual(
            expect.arrayContaining([
                "the client and the crypto side speak different protocol versions",
                "the crypto side sent a malformed result",
                "the client sent a malformed transport answer",
            ]),
        );
        expect(findCryptoInBuild(next).some((f) => /forbid-test-doubles|matrix_sdk|crypto\.worker/.test(f.marker))).toBe(false);
    });

    it("names FakeCrypto on its own as the test double", () => {
        writeFileSync(join(next, "static", "chunks", "page.js"), "class FakeCrypto {}");
        expect(findCryptoInBuild(next)).toEqual([{ file: "static/chunks/page.js", marker: "FakeCrypto" }]);
        writeFileSync(join(next, "static", "chunks", "page.js"), "x.test-double.not-encrypted.olm");
        expect(findCryptoInBuild(next)).toEqual([{ file: "static/chunks/page.js", marker: "x.test-double" }]);
    });

    it("on a finding, removes the build but its cache, so nothing can serve it; a clean build is left alone", () => {
        writeFileSync(join(next, "BUILD_ID"), "abc");
        expect(runCheck(next)).toBe(0);
        expect(readdirSync(next).sort()).toEqual(["BUILD_ID", "cache", "server", "static"]);

        writeFileSync(join(next, "static", "chunks", "w.js"), "chat-crypto.forbid-test-doubles");
        expect(runCheck(next)).toBe(1);
        expect(readdirSync(next)).toEqual(["cache"]);
        expect(readFileSync(join(next, "cache", "x.js"), "utf8")).toContain("chat-crypto");
    });

    it("allows crypto worker and WASM only in lazy /chat and /chat/[roomId] chunks, and fails on non-chat leaks, eager entry leaks, or test doubles in /chat", () => {
        mkdirSync(join(next, "static", "media"), { recursive: true });
        mkdirSync(join(next, "server", "app", "(pages)", "chat", "page"), { recursive: true });
        mkdirSync(join(next, "server", "app", "(pages)", "chat", "[roomId]", "page"), { recursive: true });
        mkdirSync(join(next, "server", "app", "login"), { recursive: true });
        mkdirSync(join(next, "server", "app", "(pages)", "chat-unrelated", "page"), { recursive: true });

        writeFileSync(join(next, "static", "chunks", "root.js"), "console.log('root')");
        writeFileSync(join(next, "static", "chunks", "login.js"), "console.log('login')");
        writeFileSync(join(next, "static", "chunks", "chat-entry.js"), "console.log('chat-entry')");
        writeFileSync(
            join(next, "static", "chunks", "chat-live.js"),
            'Symbol.for("chat-crypto.forbid-test-doubles"); new Worker("/_next/static/chunks/worker-boot.js");',
        );
        writeFileSync(
            join(next, "static", "chunks", "worker-boot.js"),
            'importScripts("/_next/static/chunks/worker-wasm.js"); "/_next/static/media/crypto.worker.123.ts";',
        );
        writeFileSync(
            join(next, "static", "chunks", "worker-wasm.js"),
            '"/_next/static/media/matrix_sdk_crypto_wasm_bg.123.wasm";',
        );
        writeFileSync(join(next, "static", "media", "crypto.worker.123.ts"), "");
        writeFileSync(join(next, "static", "media", "matrix_sdk_crypto_wasm_bg.123.wasm"), "\0asm");

        writeFileSync(
            join(next, "build-manifest.json"),
            JSON.stringify({
                rootMainFiles: ["static/chunks/root.js"],
                pagesChunkGroupBootstrapParams: {
                    "/(pages)/chat/page": { otherChunks: ["static/chunks/root.js", "static/chunks/chat-entry.js"] },
                    "/(pages)/chat/[roomId]/page": { otherChunks: ["static/chunks/root.js", "static/chunks/chat-entry.js"] },
                    "/login/page": { otherChunks: ["static/chunks/root.js", "static/chunks/login.js"] },
                },
            }),
        );

        const chatLoadable = JSON.stringify({
            "1": { id: 1, files: ["static/chunks/chat-live.js"] },
        });
        writeFileSync(join(next, "server", "app", "(pages)", "chat", "page", "react-loadable-manifest.json"), chatLoadable);
        writeFileSync(join(next, "server", "app", "(pages)", "chat", "[roomId]", "page", "react-loadable-manifest.json"), chatLoadable);

        writeFileSync(
            join(next, "server", "app", "(pages)", "chat", "page_client-reference-manifest.js"),
            'globalThis.__RSC_MANIFEST["/(pages)/chat/page"] = ' +
                JSON.stringify({
                    clientModules: { chatEntry: { chunks: ["/_next/static/chunks/chat-entry.js"] } },
                    entryJSFiles: { "[project]/src/app/(pages)/chat/page": ["static/chunks/root.js", "static/chunks/chat-entry.js"] },
                }) +
                ";",
        );
        writeFileSync(
            join(next, "server", "app", "login", "page_client-reference-manifest.js"),
            'globalThis.__RSC_MANIFEST["/login/page"] = ' +
                JSON.stringify({
                    clientModules: { login: { chunks: ["/_next/static/chunks/login.js"] } },
                    entryJSFiles: { "[project]/src/app/login/page": ["static/chunks/root.js", "static/chunks/login.js"] },
                }) +
                ";",
        );

        // Clean isolated build passes.
        expect(findCryptoInBuild(next)).toEqual([]);

        // 1) A non-chat route (like /chat-unrelated) referencing chat-live.js fails.
        writeFileSync(
            join(next, "server", "app", "(pages)", "chat-unrelated", "page_client-reference-manifest.js"),
            'globalThis.__RSC_MANIFEST["/(pages)/chat-unrelated/page"] = ' +
                JSON.stringify({
                    clientModules: { other: { chunks: ["/_next/static/chunks/chat-live.js"] } },
                }) +
                ";",
        );
        expect(findCryptoInBuild(next).length).toBeGreaterThan(0);
        rmSync(join(next, "server", "app", "(pages)", "chat-unrelated", "page_client-reference-manifest.js"));
        expect(findCryptoInBuild(next)).toEqual([]);

        // 2) An eager chat entry chunk directly containing crypto markers fails.
        writeFileSync(join(next, "static", "chunks", "chat-entry.js"), "chat-crypto.forbid-test-doubles");
        expect(findCryptoInBuild(next)).toEqual([
            { file: "static/chunks/chat-entry.js", marker: "chat-crypto.forbid-test-doubles" },
        ]);
        writeFileSync(join(next, "static", "chunks", "chat-entry.js"), "console.log('chat-entry')");

        // 3) Even inside /chat's lazy chunk, chat_crypto_test_double fails.
        writeFileSync(
            join(next, "static", "chunks", "chat-live.js"),
            'Symbol.for("chat-crypto.forbid-test-doubles"); new Worker("/_next/static/chunks/worker-boot.js"); "chat_crypto_test_double_NOT_ENCRYPTED";',
        );
        expect(findCryptoInBuild(next)).toEqual([
            { file: "static/chunks/chat-live.js", marker: "chat_crypto_test_double" },
        ]);

        // 4) Nested static chunk/media paths containing `/` are followed through expandReachable.
        rmSync(join(next, "static", "chunks", "worker-boot.js"));
        rmSync(join(next, "static", "chunks", "worker-wasm.js"));
        rmSync(join(next, "static", "media", "crypto.worker.123.ts"));
        rmSync(join(next, "static", "media", "matrix_sdk_crypto_wasm_bg.123.wasm"));
        mkdirSync(join(next, "static", "chunks", "nested"), { recursive: true });
        mkdirSync(join(next, "static", "media", "nested"), { recursive: true });
        writeFileSync(
            join(next, "static", "chunks", "chat-live.js"),
            'Symbol.for("chat-crypto.forbid-test-doubles"); new Worker("/_next/static/chunks/nested/worker-boot.js");',
        );
        writeFileSync(
            join(next, "static", "chunks", "nested", "worker-boot.js"),
            '"/_next/static/media/nested/crypto.worker.123.ts"; "/_next/static/media/nested/matrix_sdk_crypto_wasm_bg.123.wasm";',
        );
        writeFileSync(join(next, "static", "media", "nested", "crypto.worker.123.ts"), "");
        writeFileSync(join(next, "static", "media", "nested", "matrix_sdk_crypto_wasm_bg.123.wasm"), "\0asm");
        expect(findCryptoInBuild(next)).toEqual([]);

        // 5) Fails closed when react-loadable-manifest has no lazy /chat seeds (even if clientModules lists the chunk).
        writeFileSync(join(next, "server", "app", "(pages)", "chat", "page", "react-loadable-manifest.json"), "{}");
        writeFileSync(join(next, "server", "app", "(pages)", "chat", "[roomId]", "page", "react-loadable-manifest.json"), "{}");
        writeFileSync(
            join(next, "server", "app", "(pages)", "chat", "page_client-reference-manifest.js"),
            'globalThis.__RSC_MANIFEST["/(pages)/chat/page"] = ' +
                JSON.stringify({
                    clientModules: { chatLive: { chunks: ["/_next/static/chunks/chat-live.js"] } },
                    entryJSFiles: { "[project]/src/app/(pages)/chat/page": ["static/chunks/root.js", "static/chunks/chat-entry.js"] },
                }) +
                ";",
        );
        expect(findCryptoInBuild(next).length).toBeGreaterThan(0);
    });

    it("refuses a folder that is not a build", () => {
        expect(() => findCryptoInBuild(join(tmp, "nothing"))).toThrow(/no build/);
    });
});
