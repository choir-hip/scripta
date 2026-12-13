// Guards native permission prompts (iOS Info.plist / Mac Catalyst usage
// descriptions, Electron mac.extendInfo, Android manifests/strings) against
// carrying any current or former product name. The OS dialog already shows the
// app's name, so permission strings never need it.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { guardedNames } from "./brand.mjs";

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word, case-insensitive pattern for every current and former product name. */
export function permissionNamesPattern(brand) {
    const words = guardedNames(brand).map(escape).filter(Boolean);
    return words.length ? new RegExp(`\\b(?:${words.join("|")})\\b`, "i") : null;
}

/** Checks [label, text] pairs for any current or former product name. */
export function findPermissionPromptHits(entries, brand) {
    const pattern = permissionNamesPattern(brand);
    if (!pattern) return [];
    const hits = [];
    for (const [label, text] of entries) {
        if (typeof text === "string" && pattern.test(text)) {
            hits.push(`${label} names the product: ${text}`);
        }
    }
    return hits;
}

function plistUsageEntries(label, plistText) {
    const entries = [];
    const pattern = /<key>\s*(NS[^<]*UsageDescription)\s*<\/key>\s*<string>([^<]*)<\/string>/g;
    for (const match of plistText.matchAll(pattern)) {
        entries.push([`${label}:${match[1].trim()}`, match[2]]);
    }
    return entries;
}

const ANDROID_IDENTIFIER_STRINGS = new Set([
    "app_name",
    "title_activity_main",
    "package_name",
    "custom_url_scheme",
]);

/** Tracked files under root when it is a git checkout (gitignored generated mobile/ios and mobile/android builds are skipped); null otherwise. */
function trackedFiles(root) {
    if (!existsSync(path.join(root, ".git"))) return null;
    try {
        return new Set(execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean));
    } catch {
        return null;
    }
}

function collectPermissionEntries(root, brand) {
    const entries = [];
    const errors = [];
    const tracked = trackedFiles(root);
    const shouldCheck = (rel) => tracked === null || tracked.has(rel);

    const iosProjectPath = path.join(root, "mobile/scripts/ios-project.mjs");
    if (existsSync(iosProjectPath)) {
        try {
            const raw = execFileSync(
                process.execPath,
                [
                    "--input-type=module",
                    "-e",
                    "import { pathToFileURL } from 'node:url'; const { infoPlistBrand } = await import(pathToFileURL(process.argv[1]).href); console.log(JSON.stringify(infoPlistBrand(JSON.parse(process.argv[2])).usageDescriptions));",
                    iosProjectPath,
                    JSON.stringify(brand),
                ],
                { encoding: "utf8" },
            );
            const descriptions = JSON.parse(raw);
            for (const [key, value] of Object.entries(descriptions ?? {})) {
                entries.push([`mobile/scripts/ios-project.mjs:${key}`, value]);
            }
        } catch (error) {
            errors.push(`mobile/scripts/ios-project.mjs: failed to read usageDescriptions (${error.message})`);
        }
    }

    const iosPlistRel = "mobile/ios/App/App/Info.plist";
    const iosPlistPath = path.join(root, iosPlistRel);
    if (shouldCheck(iosPlistRel) && existsSync(iosPlistPath)) {
        entries.push(...plistUsageEntries(iosPlistRel, readFileSync(iosPlistPath, "utf8")));
    }

    for (const rel of ["desktop/electron-builder.json", "desktop/electron-builder.release.json"]) {
        const file = path.join(root, rel);
        if (!existsSync(file)) continue;
        const extendInfo = JSON.parse(readFileSync(file, "utf8"))?.mac?.extendInfo;
        if (extendInfo && typeof extendInfo === "object") {
            for (const [key, value] of Object.entries(extendInfo)) {
                if (/^NS.*UsageDescription$/.test(key) && typeof value === "string") {
                    entries.push([`${rel}:mac.extendInfo.${key}`, value]);
                }
            }
        }
    }

    const androidStringsRel = "mobile/android/app/src/main/res/values/strings.xml";
    const androidStringsPath = path.join(root, androidStringsRel);
    if (shouldCheck(androidStringsRel) && existsSync(androidStringsPath)) {
        const xml = readFileSync(androidStringsPath, "utf8");
        for (const match of xml.matchAll(/<string\s+[^>]*\bname="([^"]+)"[^>]*>([^<]*)<\/string>/g)) {
            if (ANDROID_IDENTIFIER_STRINGS.has(match[1])) continue;
            entries.push([`${androidStringsRel}:${match[1]}`, match[2]]);
        }
    }

    const pluginsDir = path.join(root, "mobile/plugins");
    if (existsSync(pluginsDir)) {
        for (const plugin of readdirSync(pluginsDir, { withFileTypes: true })) {
            if (!plugin.isDirectory()) continue;
            const manifestRel = `mobile/plugins/${plugin.name}/android/src/main/AndroidManifest.xml`;
            const manifestPath = path.join(root, manifestRel);
            if (!existsSync(manifestPath)) continue;
            const manifest = readFileSync(manifestPath, "utf8");
            for (const match of manifest.matchAll(/android:(label|description)="([^"]*)"/g)) {
                if (!match[2].startsWith("@string/")) {
                    entries.push([`${manifestRel}:android:${match[1]}`, match[2]]);
                }
            }
        }
    }

    return { entries, errors };
}

/**
 * Permission-prompt strings under `root` that carry any current or former
 * product name (or could not be read).
 */
export function permissionPromptHits(root, brand) {
    const { entries, errors } = collectPermissionEntries(root, brand);
    return [...errors, ...findPermissionPromptHits(entries, brand)];
}
