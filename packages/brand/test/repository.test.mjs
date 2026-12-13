// Guards on the repository itself: the brand is valid, every generated
// surface is in date, names appear in static surfaces only where the sync
// writes them, and the protocol code names no product (class F).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { guardedNames, loadBrand } from "../brand.mjs";
import { permissionPromptHits } from "../permissions.mjs";
import { planProse } from "../prose.mjs";
import { protocolHits } from "../rename.mjs";
import { SURFACES } from "../surfaces.mjs";
import { BRAND_PATH, syncSurfaces } from "../sync.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const brand = loadBrand(path.join(ROOT, BRAND_PATH));
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("brand.json is valid", () => {
    assert.ok(brand.name);
});

test("every generated surface matches brand.json (npm run brand:check)", () => {
    assert.deepEqual(syncSurfaces(ROOT, { check: true, brand }), { changed: [], errors: [] });
});

test("the generated surfaces name the product only where the sync writes it", () => {
    // Generate each surface for a brand whose names are a marker: any guarded
    // name left over is text the sync does not own, so a rename would miss it.
    const marker = "⁣";
    const blank = { ...brand, name: marker, emailSenderName: marker, desktop: { ...brand.desktop, dataDirName: marker } };
    const names = new RegExp(`\\b(?:${guardedNames(brand).map(escape).join("|")})\\b`);
    const hits = [];
    for (const surface of SURFACES) {
        const file = path.join(ROOT, surface.path);
        const text = surface.apply(existsSync(file) ? readFileSync(file, "utf8") : "", blank);
        for (const [i, line] of text.split("\n").entries()) if (names.test(line)) hits.push(`${surface.path}:${i + 1}: ${line.trim()}`);
    }
    assert.deepEqual(hits, [], "Word this text without the name, or make the sync own it (packages/brand/surfaces.mjs).");
});

test("the protocol code names no product, current or former (class F)", () => {
    // The same substring rule the rename's refusal and the Rust guard use.
    assert.deepEqual(protocolHits(ROOT, [...guardedNames(brand), brand.slug, brand.urlScheme]), []);
});

test("allow-listed prose carries no former name (npm run brand:check)", () => {
    assert.deepEqual(planProse(ROOT, brand.formerNames, brand.name).map(({ rel }) => rel), []);
});

test("native permission prompts carry no product name, current or former (npm run brand:check)", () => {
    assert.deepEqual(permissionPromptHits(ROOT, brand), []);
});
