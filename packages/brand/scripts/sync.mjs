#!/usr/bin/env node
// npm run brand:sync     write every generated surface from packages/brand/brand.json,
//                        and bring allow-listed prose that still carries a former
//                        name up to the current one
// npm run brand:check    exit 1 if a surface is out of date or prose carries a
//                        former name (CI); writes nothing
// Options: --root <dir> (default: the repository). See docs/renaming.md.
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BrandError } from "../brand.mjs";
import { SURFACES } from "../surfaces.mjs";
import { syncBrand } from "../sync.mjs";

const args = process.argv.slice(2);
const check = args.includes("--check");
const rootAt = args.indexOf("--root");
const root = rootAt === -1 ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..") : path.resolve(args[rootAt + 1]);

let result;
try {
    result = syncBrand(root, { check });
} catch (error) {
    if (!(error instanceof BrandError)) throw error;
    console.error(error.message);
    process.exit(2);
}
const { changed, errors, prose, permissionPrompts } = result;
for (const error of errors) console.error(`✗ ${error}`);
if (check) {
    for (const file of changed) console.error(`✗ ${file} is out of date with packages/brand/brand.json`);
    for (const { rel, count } of prose) console.error(`✗ ${rel} names a former name ${count} time(s) in prose`);
    for (const hit of permissionPrompts) console.error(`✗ ${hit}`);
    if (changed.length || errors.length || prose.length || permissionPrompts.length) {
        if (changed.length || errors.length || prose.length) {
            console.error("Run `npm run brand:sync` and commit the result (docs/renaming.md).");
        }
        if (permissionPrompts.length) {
            console.error("Reword native permission prompts without any product name (docs/renaming.md).");
        }
        process.exit(1);
    }
    console.log(`✓ brand: ${SURFACES.length} generated surfaces match packages/brand/brand.json; no former name in prose; no product name in permission prompts`);
} else {
    for (const file of changed) console.log(`wrote ${file}`);
    for (const { rel, count } of prose) console.log(`rewrote ${rel} (${count} former-name mention${count === 1 ? "" : "s"})`);
    if (errors.length) process.exit(1);
    console.log(
        changed.length || prose.length
            ? `✓ brand: ${changed.length} of ${SURFACES.length} surfaces and ${prose.length} prose files updated`
            : `✓ brand: all ${SURFACES.length} surfaces up to date; no former name in prose`,
    );
}
