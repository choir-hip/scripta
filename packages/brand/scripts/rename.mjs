#!/usr/bin/env node
// npm run brand:rename -- --name "New Name" --slug new-name [options]
//
//   --url-scheme <scheme>        also change the apps' URL scheme (class E once
//                                apps are in people's hands: keep the old one then)
//   --email-sender-name <name>   sign-in email sender (default: follows the name
//                                when it was the name)
//   --app-id <id>                the phone apps' bundle id / applicationId (and the
//                                Mac Catalyst app's); refused once published
//   --desktop-app-id <id>        the Electron Mac app's bundle id; refused once published
//
// --name and --slug default to the current ones, so the identifiers can be set
// on their own: npm run brand:rename -- --app-id news.example.app
//   --dry-run                    print the plan, write nothing
//   --root <dir>                 the tree to rename (default: the repository)
//
// See docs/renaming.md for the whole procedure and what this never touches.
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BrandError } from "../brand.mjs";
import { leftovers, rename, RenameError } from "../rename.mjs";

const args = process.argv.slice(2);
const value = (flag) => {
    const at = args.indexOf(flag);
    if (at === -1) return undefined;
    const next = args[at + 1];
    if (next === undefined || next.startsWith("--")) usage(`${flag} needs a value`);
    return next;
};
function usage(message) {
    console.error(
        `${message}\nusage: npm run brand:rename -- [--name "New Name" --slug new-name] [--url-scheme s] [--email-sender-name n] [--app-id id] [--desktop-app-id id] [--dry-run]`,
    );
    process.exit(2);
}
const known = new Set(["--name", "--slug", "--url-scheme", "--email-sender-name", "--app-id", "--desktop-app-id", "--root", "--dry-run"]);
for (const [i, arg] of args.entries()) if (arg.startsWith("--") && !known.has(arg)) usage(`unknown option ${arg}`);
else if (!arg.startsWith("--") && !known.has(args[i - 1])) usage(`unexpected argument ${arg}`);

const name = value("--name");
const slug = value("--slug");
const changes = ["--name", "--slug", "--url-scheme", "--email-sender-name", "--app-id", "--desktop-app-id"];
if (!changes.some((flag) => args.includes(flag))) usage("nothing to change: give --name and --slug, or another option");
const dryRun = args.includes("--dry-run");
const root = value("--root") ? path.resolve(value("--root")) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

let result;
try {
    result = rename(
        root,
        {
            name,
            slug,
            urlScheme: value("--url-scheme"),
            emailSenderName: value("--email-sender-name"),
            appId: value("--app-id"),
            desktopAppId: value("--desktop-app-id"),
        },
        { dryRun },
    );
} catch (error) {
    if (!(error instanceof RenameError || error instanceof BrandError)) throw error;
    console.error(error.message);
    process.exit(1);
}

const { from, to } = result;
const verb = dryRun ? "would change" : "changed";
const heading = from.name === to.name && from.slug === to.slug ? `"${to.name}" (${to.slug}), name unchanged` : `"${from.name}" (${from.slug}) -> "${to.name}" (${to.slug})`;
console.log(`${dryRun ? "Plan" : "Renamed"}: ${heading}${dryRun ? " — dry run, nothing written" : ""}\n`);
console.log(`brand.json: ${result.brandChanged ? verb : "unchanged"}`);
for (const field of ["name", "slug", "urlScheme", "emailSenderName", "formerNames", "mobile.appId", "desktop.appId"]) {
    const get = (brand) => field.split(".").reduce((value, key) => value?.[key], brand);
    const before = JSON.stringify(get(from));
    const after = JSON.stringify(get(to));
    if (before !== after) console.log(`  ${field}: ${before} -> ${after}`);
}
console.log(`\nB  generated surfaces ${verb}: ${result.surfaces.length}`);
for (const file of result.surfaces) console.log(`  ${file}`);
const total = result.prose.reduce((sum, { count }) => sum + count, 0);
console.log(`\nC  prose ${verb}: ${total} mentions in ${result.prose.length} files`);
for (const { rel, count } of result.prose) console.log(`  ${rel} (${count})`);
if (from.name !== to.name && !dryRun) {
    console.log(`\nLeft as they are (mentions of "${from.name}" in any casing, after the rename):`);
    for (const group of leftovers(root, from.name)) console.log(`  ${group.label}: ${group.occurrences} in ${group.files} files`);
}
console.log("\nNever touched: identifiers, env names, storage keys, database, infra, signing and store records (docs/renaming.md, classes D, E, F). The app ids change only through --app-id and --desktop-app-id.");
if (!dryRun) console.log("Next: npm run brand:check && npm run brand:test, then the verification in docs/renaming.md.");
