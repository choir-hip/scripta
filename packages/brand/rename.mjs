// The rename: new values into brand.json, the generated surfaces synced,
// and the old display name rewritten in class-C prose (prose.mjs). Nothing
// in classes D, E or F of docs/renaming.md changes; the summary says what
// was left and why.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { brandProblems, formatBrand, loadBrand } from "./brand.mjs";
import { planProse } from "./prose.mjs";
import { BRAND_PATH, syncSurfaces } from "./sync.mjs";

export class RenameError extends Error {}

/**
 * Code whose labels, event types, algorithm names and key contexts must never
 * carry a product name (class F). A rename refuses a name already in them:
 * the guards there would then fail, or worse, a label would look branded.
 */
export const PROTOCOL_PATHS = [
    "packages/pqolm/src",
    "packages/matrix-crypto/patches",
    "packages/matrix-crypto/glue",
    "packages/matrix-crypto/wasm-binding",
    "packages/matrix-crypto/series-tests",
    "packages/matrix-crypto/idb-tests",
    "packages/chat-crypto", // not there yet; a missing path is skipped
    "backend/src/modules/matrix-identity",
];

function walk(dir, out = []) {
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", "target", "pkg", "dist"].includes(entry.name)) continue;
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(child, out);
        else if (entry.isFile()) out.push(child);
    }
    return out;
}

/**
 * Protocol files that contain the name, slug or scheme anywhere, in any
 * casing: the same substring rule as packages/pqolm/tests/labels.rs, so a
 * short name such as "olm" is refused here rather than failing that guard
 * after the rename. The npm scope of shared declarations (`@mike/contracts`)
 * is a package name, not a label, and is skipped.
 */
export function protocolHits(root, values) {
    const hits = [];
    const lowered = [...new Set(values.map((value) => value.toLowerCase()))];
    for (const dir of PROTOCOL_PATHS) {
        for (const file of walk(path.join(root, dir))) {
            const source = readFileSync(file, "utf8").replace(/@[\w-]+\/[\w-]+/g, "").toLowerCase();
            for (const value of lowered) if (source.includes(value)) hits.push(`${path.relative(root, file)} contains "${value}"`);
        }
    }
    return hits;
}

/** The brand after a rename (pure). */
export function renamedBrand(brand, { name = brand.name, slug = brand.slug, urlScheme, emailSenderName, appId, desktopAppId }) {
    const next = { ...brand, name, slug };
    if (urlScheme !== undefined) next.urlScheme = urlScheme;
    if (appId !== undefined) next.mobile = { ...brand.mobile, appId };
    if (desktopAppId !== undefined) next.desktop = { ...brand.desktop, appId: desktopAppId };
    if (emailSenderName !== undefined) next.emailSenderName = emailSenderName;
    else if (brand.emailSenderName === brand.name) next.emailSenderName = name;
    const former = new Set(brand.formerNames);
    if (brand.name !== name) former.add(brand.name);
    former.delete(name);
    next.formerNames = [...former].sort();
    return next;
}

/** Groups of files that still mention a name after a rename, by why they were left. */
export const LEFT_CLASSES = [
    { label: "F  protocol code (must never carry a product name; guarded)", test: (rel) => /^packages\/(?:pqolm|matrix-crypto)\/|^backend\/src\/modules\/matrix-identity\//.test(rel) },
    { label: "records  goals/, dated reports and evidence (keep the name they were written with)", test: (rel) => /^(?:goals|reports|research_notes)\/|^docs\/(?:reports|test-evidence|incidents)\/|\d{4}-\d{2}-\d{2}/.test(rel) },
    { label: "E/D  infrastructure and deploy config (live units, paths, hosts; owner decision)", test: (rel) => /^infra\/|^\.github\/|^docker|^scripts\/(?:staging|one-stack|e2e-local)/.test(rel) },
    { label: "brand  the brand package, runbook and checklist (talk about names)", test: (rel) => /^packages\/brand\/|^docs\/(?:renaming|app-store-readiness|upstream-watch)\.md$|^CREDITS\.md$/.test(rel) },
    { label: "D  identifiers, keys, env names, package names, tests and operator text in code", test: () => true },
];

function listFiles(root) {
    if (existsSync(path.join(root, ".git"))) {
        try {
            return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
        } catch {
            // fall through to a walk
        }
    }
    return walk(root).map((file) => path.relative(root, file).split(path.sep).join("/")).filter((rel) => !rel.startsWith(".git/"));
}

/** Files under root that mention `name` in any casing, grouped by LEFT_CLASSES. */
export function leftovers(root, name) {
    const pattern = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    const groups = LEFT_CLASSES.map((group) => ({ label: group.label, files: 0, occurrences: 0 }));
    for (const rel of listFiles(root)) {
        if (/(?:^|\/)package-lock\.json$|\.(?:png|jpe?g|gif|ico|icns|pdf|docx?|xlsx|zip|wasm|bin|onnx|woff2?|ttf|otf|mp3|wav|m4a)$/i.test(rel)) continue;
        let source;
        try {
            source = readFileSync(path.join(root, rel), "utf8");
        } catch {
            continue;
        }
        const count = source.match(pattern)?.length ?? 0;
        if (!count) continue;
        const index = LEFT_CLASSES.findIndex((group) => group.test(rel));
        groups[index].files += 1;
        groups[index].occurrences += count;
    }
    return groups.filter((group) => group.files);
}

/**
 * Renames the product under `root`. With `dryRun`, writes nothing and
 * returns the plan. Throws a RenameError (and changes nothing) on an invalid
 * value or a name the protocol code already contains.
 */
export function rename(root, options, { dryRun = false } = {}) {
    const brandFile = path.join(root, BRAND_PATH);
    const brand = loadBrand(brandFile);
    if (brand.identifierStatus === "published" && options.urlScheme !== undefined && options.urlScheme !== brand.urlScheme) {
        throw new RenameError("refusing the rename: the URL scheme is published (identifierStatus); keep it, or register the new one beside it (docs/renaming.md)");
    }
    // Bundle and application ids are permanent once a store record exists:
    // a new one is a new app. Changing them is a separate, explicit option,
    // and refused once published.
    const idChanges = [
        ["mobile.appId", options.appId, brand.mobile.appId],
        ["desktop.appId", options.desktopAppId, brand.desktop.appId],
    ].filter(([, wanted, current]) => wanted !== undefined && wanted !== current);
    if (brand.identifierStatus === "published" && idChanges.length) {
        throw new RenameError(
            `refusing the rename: ${idChanges.map(([field]) => field).join(" and ")} cannot change once published (identifierStatus); a new id is a new app (docs/renaming.md)`,
        );
    }
    const next = renamedBrand(brand, options);
    const problems = brandProblems(next);
    if (problems.length) throw new RenameError(`refusing the rename:\n  - ${problems.join("\n  - ")}`);
    const hits = protocolHits(root, [...new Set([next.name, next.slug, next.urlScheme])]);
    if (hits.length) throw new RenameError(`refusing the rename: protocol code must never carry a product name (class F):\n  - ${hits.join("\n  - ")}`);

    // Every former name (the old one included) becomes the new one in prose,
    // so text that arrived with a name from before is caught up too.
    const prose = planProse(root, next.formerNames, next.name);
    const brandChanged = formatBrand(next) !== readFileSync(brandFile, "utf8");
    let surfaces;
    if (dryRun) {
        surfaces = syncSurfaces(root, { check: true, brand: next });
    } else {
        if (brandChanged) writeFileSync(brandFile, formatBrand(next));
        for (const { rel, after } of prose) writeFileSync(path.join(root, rel), after);
        surfaces = syncSurfaces(root, { brand: next });
    }
    if (surfaces.errors.length) throw new RenameError(`generated surfaces failed:\n  - ${surfaces.errors.join("\n  - ")}`);
    return { from: brand, to: next, brandChanged, surfaces: surfaces.changed, prose: prose.map(({ rel, count }) => ({ rel, count })) };
}
