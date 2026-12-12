// node --test scripts/ci/chat-crypto-release-gate.test.mjs (run by CI's gate job and npm run verify)
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, touchesRelease } from "./chat-crypto-release-gate.mjs";

const trusted = { base: "abc", baseIsAncestor: true, baseHasGate: true };

test("a change to the release or to anything it is built from rebuilds", () => {
    for (const path of [
        "packages/chat-crypto/release/binding/pkg/matrix_sdk_crypto_wasm_bg.wasm",
        "packages/chat-crypto/release/release-manifest.json",
        "packages/chat-crypto/src/driver.ts",
        "packages/matrix-crypto/patches/sdk/0001.patch",
        "packages/matrix-crypto/wasm-binding/Dockerfile",
        "packages/pqolm/src/lib.rs",
        "LICENSE",
        "scripts/ci/chat-crypto-release-gate.mjs",
    ]) {
        assert.equal(touchesRelease(path), true, path);
        assert.equal(decide({ event: "push", ...trusted, changed: ["frontend/x.ts", path] }).rebuild, true, path);
        assert.equal(decide({ event: "pull_request", ...trusted, changed: [path] }).rebuild, true, path);
    }
});

test("other changes skip the rebuild", () => {
    for (const path of ["frontend/src/app/page.tsx", "backend/src/app.ts", "packages/brand/brand.json", "LICENSE.md", "packages/chat-cryptography/x"]) {
        assert.equal(touchesRelease(path), false, path);
    }
    assert.deepEqual(decide({ event: "push", ...trusted, changed: ["frontend/x.ts"] }), { rebuild: false, reason: "no release input changed since abc" });
    assert.equal(decide({ event: "pull_request", ...trusted, changed: [] }).rebuild, false);
});

test("anything uncertain rebuilds", () => {
    assert.equal(decide({ event: "workflow_dispatch", ...trusted, changed: [] }).rebuild, true);
    assert.equal(decide({ event: "schedule", ...trusted, changed: [] }).rebuild, true);
    assert.equal(decide({ event: undefined, ...trusted, changed: [] }).rebuild, true);
    assert.equal(decide({ event: "push", base: null, changed: [] }).rebuild, true);
    assert.equal(decide({ event: "push", ...trusted, baseIsAncestor: false, changed: [] }).rebuild, true);
    // The first green commit with the gate is the first trusted base; one before it never rebuilt.
    assert.equal(decide({ event: "push", ...trusted, baseHasGate: false, changed: [] }).rebuild, true);
    assert.equal(decide({ event: "push", ...trusted, changed: null }).rebuild, true);
    assert.equal(decide({ event: "pull_request", base: null, changed: [] }).rebuild, true);
});
