import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";

import { brandProblems, BrandError, guardedNames, parseBrand } from "../brand.mjs";
import { findPermissionPromptHits, permissionPromptHits } from "../permissions.mjs";
import { commentRanges, rewriteComments, rewriteMarkdown } from "../prose.mjs";
import { rename, RenameError, renamedBrand } from "../rename.mjs";
import { syncBrand, syncSurfaces } from "../sync.mjs";
import { BRAND, FILES, makeTree, snapshot } from "./fixture.mjs";

const trees = [];
const tree = () => {
    const root = makeTree();
    trees.push(root);
    syncSurfaces(root); // writes desktop/src/brand.json, the one surface the fixture lacks
    return root;
};
after(() => {
    for (const root of trees) rmSync(root, { recursive: true, force: true });
});
const read = (root, rel) => readFileSync(path.join(root, rel), "utf8");

test("a valid brand has no problems; each invalid field is named", () => {
    assert.deepEqual(brandProblems(BRAND), []);
    const bad = { ...BRAND, name: " Acme", slug: "Acme", urlScheme: "a b", formerNames: ["Bolt", "Bolt"], mobile: { appId: "app" }, identifierStatus: "final" };
    const problems = brandProblems(bad).join("\n");
    for (const field of ['"name"', '"slug"', '"urlScheme"', '"formerNames"', '"mobile.appId"', '"identifierStatus"']) assert.match(problems, new RegExp(field.replace(".", "\\.")));
    assert.throws(() => parseBrand("{"), BrandError);
    assert.throws(() => parseBrand(JSON.stringify({ ...BRAND, slug: "" })), /"slug" must match/);
});

test("guarded names are the current and former names", () => {
    assert.deepEqual(guardedNames(BRAND), ["Acme", "Zed"]);
});

test("a rename records the old name and drops the new one from formerNames, sorted", () => {
    const next = renamedBrand(BRAND, { name: "Bolt", slug: "bolt" });
    assert.equal(next.name, "Bolt");
    assert.deepEqual(next.formerNames, ["Acme", "Zed"]);
    assert.deepEqual(renamedBrand(next, { name: "Zed", slug: "zed" }).formerNames, ["Acme", "Bolt"], "renaming back to a former name takes it off the list");
    assert.equal(next.emailSenderName, "Bolt", "the sender follows the name when it was the name");
    assert.equal(next.urlScheme, "acme", "the scheme changes only when asked");
    const custom = renamedBrand({ ...BRAND, emailSenderName: "Acme Sign-in" }, { name: "Bolt", slug: "bolt" });
    assert.equal(custom.emailSenderName, "Acme Sign-in");
});

test("sync is idempotent, and check fails after a generated surface is edited", () => {
    const root = tree();
    const before = snapshot(root);
    assert.deepEqual(syncSurfaces(root), { changed: [], errors: [] });
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(syncSurfaces(root, { check: true }), { changed: [], errors: [] });
    writeFileSync(path.join(root, "mobile/www/offline.html"), read(root, "mobile/www/offline.html").replace("<title>Acme</title>", "<title>Edited</title>"));
    const edited = snapshot(root);
    assert.deepEqual(syncSurfaces(root, { check: true }).changed, ["mobile/www/offline.html"]);
    assert.deepEqual(snapshot(root), edited, "check writes nothing");
});

test("sync reports a surface whose shape changed instead of guessing", () => {
    const root = tree();
    writeFileSync(path.join(root, "docker-compose.yml"), "services: {}\n");
    const { errors } = syncSurfaces(root, { check: true });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /docker-compose\.yml: expected 1 GOTRUE_SMTP_SENDER_NAME line, found 0/);
});

test("a rename updates the brand, the surfaces and class-C prose, and nothing else", () => {
    const root = tree();
    const before = snapshot(root);
    const result = rename(root, { name: "Bolt", slug: "bolt", urlScheme: "bolt" });
    const now = snapshot(root);
    const changed = Object.keys(now).filter((rel) => now[rel] !== before[rel]).sort();
    assert.deepEqual(changed, [
        "README.md",
        "desktop/electron-builder.json",
        "desktop/electron-builder.release.json",
        "desktop/package.json",
        "desktop/src/brand.json",
        "desktop/src/pages/connect.html",
        "docker-compose.yml",
        "docs/guide.md",
        "frontend/src/app.ts",
        "mobile/capacitor.config.ts",
        "mobile/www/index.html",
        "mobile/www/offline.html",
        "packages/brand/brand.json",
        "word-addin/manifest.xml",
        "word-addin/src/commands/commands.html",
        "word-addin/src/taskpane/index.html",
    ]);
    assert.deepEqual(result.prose.map(({ rel }) => rel).sort(), ["README.md", "docs/guide.md", "frontend/src/app.ts"]);

    const brand = JSON.parse(read(root, "packages/brand/brand.json"));
    assert.equal(brand.name, "Bolt");
    assert.equal(brand.urlScheme, "bolt");
    assert.deepEqual(brand.formerNames, ["Acme", "Zed"]);
    assert.equal(brand.mobile.appId, "com.example.app", "identifiers are never renamed");
    assert.equal(brand.desktop.dataDirName, "Acme", "the data folder keeps its name");

    assert.equal(
        read(root, "README.md"),
        [
            "# Bolt",
            "",
            "Bolt is a tool. Bolt's docs live at https://acme.example/Acme and [the guide](docs/Acme.md).",
            "Run `Acme --help` or set `ACME_URL`; the AcmeApi class and acme-cli stay.",
            "",
            "> Owner: call it Acme.",
            "",
            "```sh",
            "Acme start",
            "```",
            "",
            "This fork differs from upstream Acme in two ways.",
            "",
        ].join("\n"),
    );
    assert.equal(read(root, "frontend/src/app.ts"), '// Bolt renders this page.\n/**\n * Bolt helper.\n */\nconst label = "Acme"; // Acme trailing comment stays\n');
    assert.match(read(root, "mobile/capacitor.config.ts"), /appName: "Bolt",\n/);
    assert.match(read(root, "word-addin/manifest.xml"), /<DisplayName DefaultValue="Bolt" \/>/);
    assert.match(read(root, "docker-compose.yml"), /GOTRUE_SMTP_SENDER_NAME: "Bolt"/);
    assert.deepEqual(JSON.parse(read(root, "desktop/src/brand.json")).name, "Bolt");
});

test("a rename there and back restores every file but keeps the trial name guarded", () => {
    // Bolt is not a former name before the trial. Renaming back takes Acme off
    // formerNames and leaves Bolt on it: a name that was in the tree stays
    // guarded. A trial that never shipped is undone exactly with git instead.
    const root = tree();
    const before = snapshot(root);
    rename(root, { name: "Bolt", slug: "bolt", urlScheme: "bolt" });
    assert.notDeepEqual(snapshot(root), before);
    rename(root, { name: "Acme", slug: "acme", urlScheme: "acme" });
    const after = snapshot(root);
    const changed = Object.keys(after).filter((rel) => after[rel] !== before[rel]);
    assert.deepEqual(changed, ["packages/brand/brand.json"]);
    assert.deepEqual(JSON.parse(after["packages/brand/brand.json"]), { ...BRAND, formerNames: ["Bolt", "Zed"] });
});

test("prose that arrives with a former name fails the check, and sync brings it up to date", () => {
    const root = tree();
    writeFileSync(path.join(root, "docs/merged.md"), "Zed and `Zed` again.\n");
    writeFileSync(path.join(root, "frontend/src/merged.ts"), '// Zed did this.\nconst x = "Zed";\n');
    const check = syncBrand(root, { check: true });
    assert.deepEqual(check.changed, []);
    assert.deepEqual(check.prose.map(({ rel }) => rel).sort(), ["docs/merged.md", "frontend/src/merged.ts"]);
    assert.equal(read(root, "docs/merged.md"), "Zed and `Zed` again.\n", "check writes nothing");
    syncBrand(root);
    assert.equal(read(root, "docs/merged.md"), "Acme and `Zed` again.\n");
    assert.equal(read(root, "frontend/src/merged.ts"), '// Acme did this.\nconst x = "Zed";\n');
    assert.deepEqual(syncBrand(root, { check: true }).prose, []);
});

test("a rename also catches up prose that still carries an older former name", () => {
    const root = tree();
    writeFileSync(path.join(root, "docs/merged.md"), "Zed and Acme.\n");
    rename(root, { name: "Bolt", slug: "bolt" });
    assert.equal(read(root, "docs/merged.md"), "Bolt and Bolt.\n");
});

test("a rename run twice changes nothing the second time", () => {
    const root = tree();
    rename(root, { name: "Bolt", slug: "bolt" });
    const once = snapshot(root);
    const again = rename(root, { name: "Bolt", slug: "bolt" });
    assert.equal(again.brandChanged, false);
    assert.deepEqual(again.surfaces, []);
    assert.deepEqual(again.prose, []);
    assert.deepEqual(snapshot(root), once);
});

test("a dry run writes nothing and reports the plan", () => {
    const root = tree();
    const before = snapshot(root);
    const plan = rename(root, { name: "Bolt", slug: "bolt" }, { dryRun: true });
    assert.deepEqual(snapshot(root), before);
    assert.equal(plan.brandChanged, true);
    assert.ok(plan.surfaces.includes("word-addin/manifest.xml"));
    assert.deepEqual(plan.prose.map(({ rel }) => rel).sort(), ["README.md", "docs/guide.md", "frontend/src/app.ts"]);
});

test("an invalid slug, scheme or name is refused and nothing changes", () => {
    const root = tree();
    const before = snapshot(root);
    assert.throws(() => rename(root, { name: "Bolt", slug: "Bolt Co" }), /"slug" must match/);
    assert.throws(() => rename(root, { name: "Bolt", slug: "bolt", urlScheme: "bolt://" }), /"urlScheme" must match/);
    assert.throws(() => rename(root, { name: "<Bolt>", slug: "bolt" }), /"name" must be/);
    assert.deepEqual(snapshot(root), before);
});

test("a name the protocol code carries even inside a word is refused (the Rust guard's substring rule)", () => {
    const root = tree();
    const before = snapshot(root);
    // The fixture's label is "x.olm-hybrid.v1": "olm" and "Hybrid" are inside it.
    assert.throws(() => rename(root, { name: "Olm", slug: "olm" }), /contains "olm"/);
    assert.throws(() => rename(root, { name: "Hybrid", slug: "hyb" }), /contains "hybrid"/);
    assert.deepEqual(snapshot(root), before);
});

test("a missing protocol path is skipped, not an error", () => {
    const root = tree();
    rmSync(path.join(root, "packages/pqolm"), { recursive: true });
    rename(root, { name: "Bolt", slug: "bolt" });
    assert.equal(JSON.parse(read(root, "packages/brand/brand.json")).name, "Bolt");
});

test("a name the protocol code already carries is refused (class F)", () => {
    const root = makeTree({ ...FILES, "packages/pqolm/src/labels.rs": 'pub const LABEL: &str = "x.bolt-olm.v1";\n' });
    trees.push(root);
    syncSurfaces(root);
    const before = snapshot(root);
    assert.throws(() => rename(root, { name: "Bolt", slug: "bolt" }), (error) => error instanceof RenameError && /protocol code must never carry/.test(error.message));
    assert.deepEqual(snapshot(root), before);
});

test("a published URL scheme is not changed by a rename", () => {
    const root = makeTree({ ...FILES, "packages/brand/brand.json": `${JSON.stringify({ ...BRAND, identifierStatus: "published" }, null, 2)}\n` });
    trees.push(root);
    syncSurfaces(root);
    assert.throws(() => rename(root, { name: "Bolt", slug: "bolt", urlScheme: "bolt" }), /URL scheme is published/);
    rename(root, { name: "Bolt", slug: "bolt" });
    assert.equal(JSON.parse(read(root, "packages/brand/brand.json")).urlScheme, "acme");
});

test("prose rewriting leaves identifiers, paths, code and quotes alone", () => {
    const cases = [
        ["Acme's app", "Bolt's app"],
        ["AcmeIcon and acme and ACME_X", "AcmeIcon and acme and ACME_X"],
        ["@acme/contracts and x/Acme and .Acme", "@acme/contracts and x/Acme and .Acme"],
        ["Acme.app is built", "Bolt.app is built"],
        ["Acme-specific", "Bolt-specific"],
        ["upstream's Acme stays", "upstream's Acme stays"],
        ['<img alt="Acme"> Acme', '<img alt="Acme"> Bolt'],
    ];
    for (const [input, expected] of cases) assert.equal(rewriteMarkdown(input, ["Acme"], "Bolt"), expected, input);
    assert.equal(rewriteMarkdown("~~~\nAcme\n~~~\nAcme", ["Acme"], "Bolt"), "~~~\nAcme\n~~~\nBolt");
    // A code span that wraps across lines (quoted program output) stays whole.
    assert.equal(rewriteMarkdown("The log says `[x] Acme\nproject` for Acme.", ["Acme"], "Bolt"), "The log says `[x] Acme\nproject` for Bolt.");
    assert.equal(rewriteMarkdown("Zed and Acme", ["Acme", "Zed"], "Bolt"), "Bolt and Bolt");
    assert.equal(rewriteComments('  // Acme\n  call("Acme");\n  /**\n   * Acme\n   */\n', ["Acme"], "Bolt"), '  // Bolt\n  call("Acme");\n  /**\n   * Bolt\n   */\n');
});

test("comment rewriting never touches a string, template literal or regular expression", () => {
    const source = [
        "const page = `",
        "// Acme in a template",
        " * Acme starred",
        "${flag ? \"// Acme\" : `",
        "// Acme nested`}",
        "`;",
        "const quote = /\"/; // Acme after code",
        "const swift = \"\"\"",
        "// Acme in a block string",
        "\"\"\";",
        "const s = '// Acme';",
        "// Acme real",
        "",
    ].join("\n");
    const out = rewriteComments(source, ["Acme"], "Bolt");
    assert.equal(out, source.replace("// Acme real", "// Bolt real"));
    // The tokenizer sees exactly the real comments.
    const comments = commentRanges(source).map(([start, end]) => source.slice(start, end));
    assert.deepEqual(comments, ["// Acme after code", "// Acme real"]);
});

test("the app ids change only through their own options, and change only their surfaces", () => {
    const root = tree();
    const before = snapshot(root);
    const nameOnly = rename(root, { name: "Bolt", slug: "bolt" }, { dryRun: true });
    assert.equal(nameOnly.to.mobile.appId, "com.example.app", "a rename alone never changes an id");
    const result = rename(root, { appId: "news.example.app" });
    assert.equal(result.to.name, "Acme", "the name defaults to the current one");
    const now = snapshot(root);
    const changed = Object.keys(now).filter((rel) => now[rel] !== before[rel]).sort();
    assert.deepEqual(changed, ["mobile/capacitor.config.ts", "packages/brand/brand.json"]);
    assert.match(now["mobile/capacitor.config.ts"], /appId: "news\.example\.app",/);
    const brand = JSON.parse(now["packages/brand/brand.json"]);
    assert.equal(brand.mobile.appId, "news.example.app");
    assert.equal(brand.desktop.appId, "com.example.desktop");
    assert.deepEqual(brand.formerNames, ["Zed"]);
    rename(root, { desktopAppId: "news.example.desktop" });
    assert.match(read(root, "desktop/electron-builder.json"), /"appId": "news\.example\.desktop"/);
    assert.match(read(root, "desktop/electron-builder.release.json"), /"appId": "news\.example\.desktop"/);
    // Idempotent.
    const again = rename(root, { appId: "news.example.app", desktopAppId: "news.example.desktop" });
    assert.equal(again.brandChanged, false);
    assert.deepEqual(again.surfaces, []);
});

test("an invalid app id is refused, and a published one cannot change", () => {
    const root = tree();
    const before = snapshot(root);
    assert.throws(() => rename(root, { appId: "News.Example-App" }), /"mobile\.appId" must match/);
    assert.throws(() => rename(root, { desktopAppId: "single" }), /"desktop\.appId" must match/);
    assert.deepEqual(snapshot(root), before);
    const published = makeTree({ ...FILES, "packages/brand/brand.json": `${JSON.stringify({ ...BRAND, identifierStatus: "published" }, null, 2)}\n` });
    trees.push(published);
    syncSurfaces(published);
    assert.throws(() => rename(published, { appId: "news.example.app" }), /mobile\.appId cannot change once published/);
    assert.throws(() => rename(published, { name: "Bolt", slug: "bolt", desktopAppId: "news.example.desktop" }), /desktop\.appId cannot change once published/);
    rename(published, { appId: "com.example.app" }); // the same id is not a change
});

test("the chat crypto package is protocol code (class F): guarded, and left alone by a rename", async () => {
    const { LEFT_CLASSES, PROTOCOL_PATHS } = await import("../rename.mjs");
    assert.ok(PROTOCOL_PATHS.includes("packages/chat-crypto"));
    const classOf = (rel) => LEFT_CLASSES.find((c) => c.test(rel))?.label.split(" ")[0];
    assert.equal(classOf("packages/chat-crypto/src/driver.ts"), "F");
    assert.equal(classOf("packages/matrix-crypto/glue/src/lib.rs"), "F");
    assert.equal(classOf("packages/brand/brand.json"), "brand", "the control: another class");
});

test("permission prompt guard catches current and former product names while ignoring build-setting placeholders", () => {
    assert.deepEqual(
        findPermissionPromptHits(
            [
                ["ok-camera", "Used when you scan a document."],
                ["ok-speech", "Speech recognition turns your dictation into text on this $(ZED_DEVICE_NAME)."],
                ["bad-current", "Acme uses the camera when you scan a document."],
                ["bad-former", "Zed saves pictures to your photo library."],
                ["bad-lower", "zed opens your photo library."],
            ],
            BRAND,
        ),
        [
            "bad-current names the product: Acme uses the camera when you scan a document.",
            "bad-former names the product: Zed saves pictures to your photo library.",
            "bad-lower names the product: zed opens your photo library.",
        ],
    );

    const root = makeTree({
        ...FILES,
        "mobile/scripts/ios-project.mjs": `export function infoPlistBrand(brand) {\n  return { usageDescriptions: { NSCameraUsageDescription: \`\${brand.name} uses the camera.\`, NSPhotoLibraryUsageDescription: "Zed opens your photos." } };\n}\n`,
        "mobile/ios/App/App/Info.plist": `<plist><dict>\n<key>NSCameraUsageDescription</key>\n<string>Zed uses the camera.</string>\n</dict></plist>\n`,
        "mobile/android/app/src/main/res/values/strings.xml": `<resources>\n<string name="app_name">Acme</string>\n<string name="title_activity_main">Acme</string>\n<string name="package_name">com.example.acme</string>\n<string name="custom_url_scheme">com.example.acme</string>\n<string translatable="false" name="camera_rationale">Acme needs camera access.</string>\n</resources>\n`,
        "desktop/electron-builder.json": `${JSON.stringify({ appId: BRAND.desktop.appId, productName: BRAND.name, mac: { extendInfo: { NSMicrophoneUsageDescription: "Acme uses the mic." } } }, null, 2)}\n`,
    });
    trees.push(root);
    syncSurfaces(root);
    const hits = permissionPromptHits(root, BRAND);
    assert.equal(hits.length, 5);
    assert.match(hits[0], /mobile\/scripts\/ios-project\.mjs:NSCameraUsageDescription/);
    assert.match(hits[1], /mobile\/scripts\/ios-project\.mjs:NSPhotoLibraryUsageDescription/);
    assert.match(hits[2], /mobile\/ios\/App\/App\/Info\.plist:NSCameraUsageDescription/);
    assert.match(hits[3], /desktop\/electron-builder\.json:mac\.extendInfo\.NSMicrophoneUsageDescription/);
    assert.match(hits[4], /mobile\/android\/app\/src\/main\/res\/values\/strings\.xml:camera_rationale/);
    assert.deepEqual(syncBrand(root, { check: true }).permissionPrompts, hits);
});
